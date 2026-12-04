import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs, { createWriteStream } from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import type { IncomingMessage, ServerResponse } from 'http';
import sirv from 'sirv';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { createInterface } from 'readline';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMP_DIR = path.resolve(__dirname, 'temp');
const MAX_DURATION_SECONDS = 3 * 60 * 60;
const PYTHON_PATH = process.platform === 'win32'
  ? path.resolve(__dirname, '.venv', 'Scripts', 'python.exe')
  : path.resolve(__dirname, '.venv', 'bin', 'python');
const SCRIPT_PATH = path.resolve(__dirname, 'scripts', 'story_addon.py');

type CamMode = 'auto' | 'manual' | 'off';
type ManualBox = [number, number, number, number];
type JobStatus = 'uploaded' | 'previewing' | 'ready' | 'running' | 'complete' | 'failed' | 'cancelled';
type Operation = 'preview' | 'generate';

interface PreviewOptions {
  camMode: CamMode;
  manualBox?: ManualBox;
}

interface UploadOptions extends PreviewOptions {
  fileExtension: string;
}

interface GenerateOptions {
  shorts: number;
  format: string;
  scenes: string[];
  labels: string;
  rangeStart: number;
  rangeEnd: number;
  lang?: string;
  story?: boolean;
  sharpFace?: boolean;
  trimSubs?: boolean;
  censor?: boolean;
  apiKey?: string;
  apiKeyType?: 'groq' | 'openrouter';
}

interface PreviewFormat {
  id: string;
  label: string;
  url: string;
}

interface PreviewResult {
  sourceUrl: string;
  sourceWidth: number;
  sourceHeight: number;
  cam: ManualBox | null;
  formats: PreviewFormat[];
}

interface ShortsJob {
  id: string;
  status: JobStatus;
  progress: number;
  message: string;
  startedAt: number;
  error?: string;
  warning?: string;
  process?: ChildProcessWithoutNullStreams;
  operation?: Operation;
  stderr: string;
  inputPath: string;
  duration: number;
  rangeStart: number;
  rangeEnd: number;
  sessionDir: string;
  previewDir: string;
  outputDir?: string;
  camMode: CamMode;
  manualBox?: ManualBox;
  preview?: PreviewResult;
  outputUrls: string[];
}

const shortsJobs = new Map<string, ShortsJob>();
const supportedExtensions = new Set(['.mp4', '.mov', '.mkv', '.webm']);
const supportedScenes = new Set([
  'explosion', 'death', 'shootout', 'fight', 'carjack', 'crash', 'chase', 'bar', 'romance',
]);
const supportedFormats = new Set([
  'split_top', 'split_bottom', 'bubble', 'card', 'dynamic', 'gameplay',
]);

function isLoopbackRequest(req: IncomingMessage): boolean {
  const address = req.socket.remoteAddress || '';
  return address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isManualBox(value: unknown): value is ManualBox {
  if (!Array.isArray(value) || value.length !== 4 || !value.every((part) => typeof part === 'number' && Number.isFinite(part))) {
    return false;
  }
  const [x, y, width, height] = value;
  return x >= 0 && y >= 0 && width > 0 && height > 0 &&
    x + width <= 1 && y + height <= 1;
}

function parseCamMode(
  value: unknown,
  box: unknown,
): PreviewOptions | string {
  if (value !== 'auto' && value !== 'manual' && value !== 'off') {
    return 'Face cam mode must be auto, manual, or off.';
  }
  if (box !== undefined && !isManualBox(box)) {
    return 'Manual face cam box needs valid x, y, width, and height fractions.';
  }
  if (value === 'manual' && box !== undefined && !isManualBox(box)) {
    return 'Manual face cam box needs valid x, y, width, and height fractions.';
  }
  return {
    camMode: value,
    manualBox: isManualBox(box) ? box : undefined,
  };
}

function isValidRange(start: unknown, end: unknown, duration: number): boolean {
  return typeof start === 'number' && Number.isInteger(start) &&
    typeof end === 'number' && Number.isInteger(end) &&
    start >= 0 && end > start && end - start >= 30 && end <= duration;
}

function formatClock(seconds: number): string {
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  const remaining = whole % 60;
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(remaining).padStart(2, '0')}`;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += data.length;
    if (bytes > 16_384) throw new Error('Request options are too large.');
    chunks.push(data);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new Error('Request options must be valid JSON.');
  }
}

function removeDirectory(directory: string): void {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    console.error(`[shorts-studio] Could not remove ${directory}: ${String(error)}`);
  }
}

function setFailed(job: ShortsJob, error: string): void {
  job.status = 'failed';
  job.error = error;
  job.message = 'Shorts Studio failed.';
  job.process = undefined;
  if (job.operation === 'generate' && job.outputDir) removeDirectory(job.outputDir);
}

function readPreviewResult(job: ShortsJob): PreviewResult {
  const manifestPath = path.join(job.previewDir, 'preview.json');
  const sourcePath = path.join(job.previewDir, 'source.jpg');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(sourcePath)) {
    throw new Error('The preview process finished without creating preview.json and source.jpg.');
  }

  const raw: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!isRecord(raw) || !Array.isArray(raw.source) || raw.source.length !== 2 ||
      !raw.source.every((value) => typeof value === 'number' && Number.isFinite(value)) ||
      !isRecord(raw.formats) || !isRecord(raw.files)) {
    throw new Error('Shorts Studio returned an invalid preview.json.');
  }

  const formats: PreviewFormat[] = [];
  for (const [id, label] of Object.entries(raw.formats)) {
    const file = raw.files[id];
    if (typeof label !== 'string' || typeof file !== 'string' || path.basename(file) !== file.split(path.sep).pop()) {
      throw new Error('Shorts Studio returned an invalid preview format.');
    }
    const previewPath = path.join(job.previewDir, path.basename(file));
    if (!fs.existsSync(previewPath)) throw new Error(`The ${id} preview image is missing.`);
    const version = fs.statSync(previewPath).mtimeMs;
    formats.push({
      id,
      label,
      url: `/temp/shorts-studio/${job.id}/preview/${path.basename(file)}?v=${version}`,
    });
  }
  if (formats.length === 0) throw new Error('Shorts Studio did not create any layout previews.');

  return {
    sourceUrl: `/temp/shorts-studio/${job.id}/preview/source.jpg?v=${fs.statSync(sourcePath).mtimeMs}`,
    sourceWidth: raw.source[0],
    sourceHeight: raw.source[1],
    cam: isManualBox(raw.cam) ? raw.cam : null,
    formats,
  };
}

function startProcess(
  job: ShortsJob,
  operation: Operation,
  args: string[],
  envVars?: Record<string, string>,
): void {
  job.operation = operation;
  job.status = operation === 'preview' ? 'previewing' : 'running';
  job.progress = 0;
  job.message = operation === 'preview' ? 'Preparing format previews…' : 'Starting Shorts generation…';
  job.startedAt = Date.now();
  job.error = undefined;
  job.warning = undefined;
  job.stderr = '';

  const spawnEnv: NodeJS.ProcessEnv = { ...process.env };
  if (envVars) {
    for (const [key, val] of Object.entries(envVars)) {
      if (val) spawnEnv[key] = val;
      else delete spawnEnv[key];
    }
  }

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(PYTHON_PATH, args, {
      cwd: __dirname,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: spawnEnv,
    });
  } catch (error) {
    setFailed(job, `Could not start the Shorts Studio processor: ${String(error)}`);
    return;
  }
  job.process = child;

  createInterface({ input: child.stdout }).on('line', (line) => {
    if (line.includes('WARNING Story Mode failed')) {
      job.warning = line.trim();
      console.warn(`[shorts-studio:${job.id}] ${line}`);
    }

    const staged = line.match(/^PROGRESS\s+([a-z0-9_-]+)\s+(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/i);
    if (staged) {
      const stage = staged[1].toLowerCase();
      const done = Number(staged[2]);
      const total = Number(staged[3]);
      const bands: Record<string, [number, number]> = operation === 'preview'
        ? { prepare: [0, 25], facecam: [25, 75], preview: [75, 100], complete: [100, 100] }
        : {
          prepare: [0, 3],
          story: [3, 20],
          audio: [3, 18],
          scenes: [18, 38],
          moments: [38, 72],
          render: [72, 97],
          finalize: [97, 99],
          complete: [100, 100],
        };
      const [begin, end] = bands[stage] || [job.progress, 95];
      const ratio = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
      job.progress = Math.max(job.progress, Math.round(begin + (end - begin) * ratio));
      const title = stage === 'facecam' ? 'Detecting face cam'
        : stage === 'prepare' ? 'Preparing selected range'
          : stage === 'story' ? 'Story Mode: reading speech'
            : stage === 'audio' ? 'Scanning audio'
              : stage === 'scenes' ? 'Scanning scenes'
                : stage === 'moments' ? 'Scoring candidate moments'
                  : stage === 'render' ? 'Rendering clips'
                    : stage === 'finalize' ? 'Finalizing audio'
                      : stage === 'complete' ? 'Complete'
                        : 'Rendering previews';
      job.message = `${title} (${Math.round(done)}/${Math.round(total)})`;
    } else {
      const legacy = line.match(/^PROGRESS\|(\d{1,3})\|(.*)$/);
      if (legacy) {
        job.progress = Math.max(0, Math.min(100, Number(legacy[1])));
        job.message = legacy[2];
      } else if (line.trim()) {
        console.log(`[shorts-studio:${job.id}] ${line}`);
      }
    }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    job.stderr = `${job.stderr}${chunk.toString()}`.slice(-8000);
    process.stderr.write(chunk);
  });
  child.on('error', (error) => {
    setFailed(job, `Could not start the Shorts Studio processor: ${error.message}`);
  });
  child.on('close', (code) => {
    job.process = undefined;
    if (job.status === 'cancelled' || job.status === 'failed') {
      if (job.operation === 'generate' && job.outputDir) removeDirectory(job.outputDir);
      return;
    }
    if (code !== 0) {
      setFailed(job, job.stderr.trim().slice(-3000) || `Shorts Studio exited with code ${code}.`);
      return;
    }
    try {
      if (operation === 'preview') {
        job.preview = readPreviewResult(job);
        job.status = 'ready';
        job.progress = 100;
        job.message = 'Previews ready. Pick a format to continue.';
        return;
      }

      const outputFiles = fs.readdirSync(job.outputDir || '')
        .filter((name) => /^short_.*\.mp4$/i.test(name))
        .sort();
      if (outputFiles.length === 0) throw new Error('Shorts Studio finished without creating a video.');
      job.status = 'complete';
      job.progress = 100;
      job.message = `${outputFiles.length} Short${outputFiles.length === 1 ? '' : 's'} ready.`;
      job.outputUrls = outputFiles.map((name) =>
        `/temp/shorts-studio/${job.id}/${path.basename(job.outputDir || '')}/${name}`
      );
    } catch (error) {
      setFailed(job, error instanceof Error ? error.message : 'Could not read the processor output.');
    }
  });
}

function stopProcessTree(child: ChildProcessWithoutNullStreams): void {
  if (!child.pid) return;
  const signalGroup = (signal: NodeJS.Signals) => {
    if (process.platform !== 'win32') process.kill(-child.pid!, signal);
    else child.kill(signal);
  };
  signalGroup('SIGTERM');
  const forceTimer = setTimeout(() => {
    try {
      signalGroup('SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        console.error(`[shorts-studio] Could not force-stop child process tree: ${String(error)}`);
      }
    }
  }, 1500);
  forceTimer.unref();
  child.once('close', () => clearTimeout(forceTimer));
}

function previewArguments(job: ShortsJob): string[] {
  const selectedDuration = job.rangeEnd - job.rangeStart;
  const args = [
    SCRIPT_PATH,
    job.inputPath,
    '--start', formatClock(job.rangeStart),
    '--end', formatClock(job.rangeEnd),
    '--at', String(selectedDuration * 0.4),
    '--preview', job.previewDir,
  ];
  if (job.camMode === 'off' || (job.camMode === 'manual' && !job.manualBox)) {
    args.push('--nocam');
  } else if (job.camMode === 'manual' && job.manualBox) {
    args.push('--cam', job.manualBox.map((value) => value.toFixed(5)).join(','));
  }
  return args;
}

function generateArguments(job: ShortsJob, options: GenerateOptions): string[] {
  const outputDir = path.join(job.sessionDir, `output-${randomUUID()}`);
  fs.mkdirSync(outputDir, { recursive: true });
  job.outputDir = outputDir;
  job.outputUrls = [];

  const args = [
    SCRIPT_PATH,
    job.inputPath,
    '--start', formatClock(options.rangeStart),
    '--end', formatClock(options.rangeEnd),
    '--shorts', String(options.shorts),
    '--format', options.format,
    '--scenes', options.scenes.length ? options.scenes.join(',') : 'off',
    '--out', outputDir,
  ];
  if (options.lang) args.push('--lang', options.lang);

  // In Story Mode, send no custom hook labels, so each clip gets its own hook (Requirement 6)
  if (!options.story) {
    const labels = options.labels.split(/[|\r\n]+/).map((label) => label.trim()).filter(Boolean);
    if (labels.length) args.push('--labels', labels.join('|'));
  }

  if (job.camMode === 'off' || !job.preview?.cam) {
    args.push('--nocam');
  } else {
    args.push('--cam', job.preview.cam.map((value) => value.toFixed(5)).join(','));
  }

  if (options.story) args.push('--story');
  if (options.sharpFace) args.push('--sharp-face');
  if (options.trimSubs) args.push('--trim-subs', '0.08');
  if (options.censor) args.push('--censor');

  return args;
}

function isPreviewOptions(value: unknown): value is UploadOptions {
  return isRecord(value) &&
    (value.camMode === 'auto' || value.camMode === 'manual' || value.camMode === 'off') &&
    (value.manualBox === undefined || isManualBox(value.manualBox)) &&
    typeof value.fileExtension === 'string' && supportedExtensions.has(value.fileExtension);
}

function isGenerateOptions(value: unknown): value is GenerateOptions {
  if (!isRecord(value) || typeof value.shorts !== 'number' || !Number.isInteger(value.shorts) ||
      value.shorts < 1 || value.shorts > 3 ||
      typeof value.format !== 'string' ||
      !supportedFormats.has(value.format) || !Array.isArray(value.scenes) ||
      value.scenes.some((scene) => typeof scene !== 'string' || !supportedScenes.has(scene)) ||
      typeof value.labels !== 'string' || value.labels.length > 1000 ||
      typeof value.rangeStart !== 'number' || !Number.isInteger(value.rangeStart) ||
      typeof value.rangeEnd !== 'number' || !Number.isInteger(value.rangeEnd)) {
    return false;
  }
  if (value.lang !== undefined &&
      (typeof value.lang !== 'string' || !/^[a-z]{2,3}(-[A-Z]{2})?$/.test(value.lang))) {
    return false;
  }
  if (value.story !== undefined && typeof value.story !== 'boolean') return false;
  if (value.sharpFace !== undefined && typeof value.sharpFace !== 'boolean') return false;
  if (value.trimSubs !== undefined && typeof value.trimSubs !== 'boolean') return false;
  if (value.censor !== undefined && typeof value.censor !== 'boolean') return false;
  if (value.apiKey !== undefined && (typeof value.apiKey !== 'string' || value.apiKey.length > 500)) return false;
  if (value.apiKeyType !== undefined && value.apiKeyType !== 'groq' && value.apiKeyType !== 'openrouter') return false;

  return true;
}

function shortsStudioMiddleware(req: IncomingMessage, res: ServerResponse, next: () => void): void {
  if (!isLoopbackRequest(req)) {
    sendJson(res, 403, { error: 'Shorts Studio is available only from localhost.' });
    return;
  }

  const segments = new URL(req.url || '/', 'http://127.0.0.1').pathname.split('/').filter(Boolean);

  if (req.method === 'POST' && segments.length === 1 && segments[0] === 'preview') {
    void (async () => {
      const rawOptions = req.headers['x-shorts-options'];
      let options: UploadOptions;
      try {
        if (typeof rawOptions !== 'string') throw new Error('Missing X-Shorts-Options header.');
        const optionsValue: unknown = JSON.parse(rawOptions) as unknown;
        if (!isPreviewOptions(optionsValue)) {
          throw new Error('Choose a supported video file and valid face cam options.');
        }
        options = optionsValue;
        if (!fs.existsSync(SCRIPT_PATH) || !fs.existsSync(PYTHON_PATH)) {
          throw new Error('Shorts Studio script or project .venv is missing.');
        }
      } catch (error) {
        sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid preview options.' });
        return;
      }

      const id = randomUUID();
      const sessionDir = path.join(TEMP_DIR, 'shorts-studio', id);
      const previewDir = path.join(sessionDir, 'preview');
      const inputPath = path.join(sessionDir, `source${options.fileExtension}`);
      fs.mkdirSync(previewDir, { recursive: true });
      let bytesWritten = 0;
      const sizeCounter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytesWritten += chunk.length;
          callback(null, chunk);
        },
      });

      try {
        await pipeline(req, sizeCounter, createWriteStream(inputPath, { flags: 'wx' }));
        if (bytesWritten === 0) throw new Error('Uploaded video is empty.');
        const source = await probeMedia(inputPath);
        if (source.duration > MAX_DURATION_SECONDS) {
          removeDirectory(sessionDir);
          sendJson(res, 413, {
            error: `Video is ${(source.duration / 3600).toFixed(3)} hours long. The maximum is 3 hours.`,
          });
          return;
        }

        const rangeEnd = Math.floor(source.duration);
        if (rangeEnd < 30) {
          removeDirectory(sessionDir);
          sendJson(res, 400, { error: 'The uploaded video must be at least 30 seconds long.' });
          return;
        }

        const job: ShortsJob = {
          id,
          status: 'uploaded',
          progress: 0,
          message: 'Video uploaded. Select a time range, then create previews.',
          startedAt: Date.now(),
          stderr: '',
          inputPath,
          duration: source.duration,
          rangeStart: 0,
          rangeEnd,
          sessionDir,
          previewDir,
          camMode: options.camMode,
          manualBox: options.manualBox,
          outputUrls: [],
        };
        shortsJobs.set(id, job);
        sendJson(res, 202, { id });
      } catch (error) {
        removeDirectory(sessionDir);
        if (res.destroyed) return;
        const message = error instanceof Error ? error.message : 'Could not receive or inspect the uploaded video.';
        sendJson(res, 400, { error: message });
      }
    })();
    return;
  }

  if (segments.length === 2 && req.method === 'POST' && segments[1] === 'preview') {
    const job = shortsJobs.get(segments[0]);
    if (!job) {
      sendJson(res, 404, { error: 'Shorts Studio session was not found.' });
      return;
    }
    if (job.process) {
      sendJson(res, 409, { error: 'Wait for the current Shorts Studio operation to finish first.' });
      return;
    }
    void readJsonBody(req).then((body) => {
      if (!isRecord(body)) throw new Error('Preview options must be a JSON object.');
      const parsed = parseCamMode(body.camMode, body.manualBox);
      if (typeof parsed === 'string') throw new Error(parsed);
      const { rangeStart, rangeEnd } = body;
      if (typeof rangeStart !== 'number' || typeof rangeEnd !== 'number' ||
          !isValidRange(rangeStart, rangeEnd, job.duration)) {
        throw new Error('Choose a valid range of at least 30 seconds within the uploaded video.');
      }
      job.camMode = parsed.camMode;
      job.manualBox = parsed.manualBox;
      job.rangeStart = rangeStart;
      job.rangeEnd = rangeEnd;
      job.preview = undefined;
      job.error = undefined;
      startProcess(job, 'preview', previewArguments(job));
      sendJson(res, 202, { id: job.id });
    }).catch((error: unknown) => {
      sendJson(res, 400, { error: error instanceof Error ? error.message : 'Could not refresh layout previews.' });
    });
    return;
  }

  if (segments.length === 2 && req.method === 'POST' && segments[1] === 'generate') {
    const job = shortsJobs.get(segments[0]);
    if (!job) {
      sendJson(res, 404, { error: 'Shorts Studio session was not found.' });
      return;
    }
    if (job.process || !job.preview) {
      sendJson(res, 409, { error: 'Generate previews and choose a format before creating Shorts.' });
      return;
    }
    void readJsonBody(req).then((body) => {
      if (!isGenerateOptions(body)) throw new Error('Shorts options are invalid. Choose 1–3 Shorts.');
      if (!isValidRange(body.rangeStart, body.rangeEnd, job.duration) ||
          body.rangeStart !== job.rangeStart || body.rangeEnd !== job.rangeEnd) {
        throw new Error('The generation range must match the range used for the current previews.');
      }
      if (!job.preview?.formats.some((format) => format.id === body.format)) {
        throw new Error('Choose a layout that has a preview image.');
      }
      const envVars: Record<string, string> = {};
      if (body.apiKey) {
        const keyType = body.apiKeyType || (body.apiKey.startsWith('gsk_') ? 'groq' : 'openrouter');
        if (keyType === 'groq') {
          envVars.GROQ_API_KEY = body.apiKey;
          envVars.OPENROUTER_API_KEY = '';
        } else {
          envVars.OPENROUTER_API_KEY = body.apiKey;
          envVars.GROQ_API_KEY = '';
        }
      }
      const args = generateArguments(job, body);
      startProcess(job, 'generate', args, envVars);
      sendJson(res, 202, { id: job.id });
    }).catch((error: unknown) => {
      sendJson(res, 400, { error: error instanceof Error ? error.message : 'Could not start Shorts generation.' });
    });
    return;
  }

  if (segments.length === 1 && req.method === 'GET') {
    const job = shortsJobs.get(segments[0]);
    if (!job) {
      sendJson(res, 404, { error: 'Shorts Studio session was not found.' });
      return;
    }
    sendJson(res, 200, {
      id: job.id,
      status: job.status,
      progress: job.progress,
      message: job.message,
      warning: job.warning,
      elapsedMs: Date.now() - job.startedAt,
      duration: job.duration,
      rangeStart: job.rangeStart,
      rangeEnd: job.rangeEnd,
      preview: job.preview,
      outputUrls: job.outputUrls,
      error: job.error,
    });
    return;
  }

  if (segments.length === 1 && req.method === 'DELETE') {
    const job = shortsJobs.get(segments[0]);
    if (!job) {
      sendJson(res, 404, { error: 'Shorts Studio session was not found.' });
      return;
    }
    if (!job.process?.pid || (job.status !== 'previewing' && job.status !== 'running')) {
      sendJson(res, 409, { error: 'This Shorts Studio operation is no longer running.' });
      return;
    }
    job.status = 'cancelled';
    job.message = 'Stopping Shorts Studio…';
    try {
      stopProcessTree(job.process);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        job.status = job.operation === 'preview' ? 'previewing' : 'running';
        job.message = 'Could not stop Shorts Studio.';
        sendJson(res, 500, { error: `Could not stop the processor: ${String(error)}` });
        return;
      }
    }
    sendJson(res, 200, { status: 'cancelled' });
    return;
  }

  if (segments.length === 0 && req.method !== 'POST') {
    sendJson(res, 405, { error: 'Use POST to upload a video for preview.' });
    return;
  }
  next();
}

async function probeMedia(filePath: string): Promise<{ duration: number; codec: string }> {
  return new Promise((resolve, reject) => {
    const probe = spawn('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name:format=duration',
      '-of', 'json',
      filePath,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      probe.kill('SIGKILL');
      reject(new Error('ffprobe timed out after 30 seconds.'));
    }, 30_000);
    probe.stdout.on('data', (chunk: Buffer) => {
      stdout = `${stdout}${chunk.toString()}`.slice(0, 256);
    });
    probe.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-2000);
    });
    probe.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`Could not start ffprobe: ${error.message}`));
    });
    probe.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(stderr.trim() || `ffprobe exited with code ${code}.`));
        return;
      }
      let metadata: { streams?: Array<{ codec_name?: string }>; format?: { duration?: string } };
      try {
        metadata = JSON.parse(stdout) as typeof metadata;
      } catch {
        reject(new Error('ffprobe returned invalid video metadata.'));
        return;
      }
      const duration = Number(metadata.format?.duration);
      const codec = metadata.streams?.[0]?.codec_name;
      if (!Number.isFinite(duration) || duration <= 0 || !codec) {
        reject(new Error('ffprobe returned an invalid video duration or codec.'));
        return;
      }
      resolve({ duration, codec: codec.toLowerCase() });
    });
  });
}

function cleanupOldSessions(): void {
  const shortsStudioDir = path.join(TEMP_DIR, 'shorts-studio');
  if (!fs.existsSync(shortsStudioDir)) return;
  const now = Date.now();
  const THIRTY_MIN_MS = 30 * 60 * 1000;
  const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
  try {
    const entries = fs.readdirSync(shortsStudioDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const sessionPath = path.join(shortsStudioDir, entry.name);
      if (shortsJobs.has(entry.name)) continue;
      try {
        const stats = fs.statSync(sessionPath);
        const age = now - stats.mtimeMs;
        const subdirs = fs.readdirSync(sessionPath);
        const outputDirs = subdirs.filter((name) => name.startsWith('output-'));
        let hasFinishedShorts = false;
        for (const outDir of outputDirs) {
          const outFiles = fs.readdirSync(path.join(sessionPath, outDir)).filter((f) => /^short_.*\.mp4$/i.test(f));
          if (outFiles.length > 0) {
            hasFinishedShorts = true;
            break;
          }
        }
        if (hasFinishedShorts && age > TWO_HOURS_MS) {
          // Keep finished shorts intact, delete only the large source video file
          const sourceFiles = subdirs.filter((name) => name.startsWith('source.'));
          for (const sf of sourceFiles) {
            fs.unlinkSync(path.join(sessionPath, sf));
            console.log(`[shorts-studio] Cleaned old source upload: ${path.join(sessionPath, sf)}`);
          }
        } else if (!hasFinishedShorts && age > THIRTY_MIN_MS) {
          removeDirectory(sessionPath);
          console.log(`[shorts-studio] Cleaned abandoned session: ${sessionPath}`);
        }
      } catch (err) {
        console.error(`[shorts-studio] Cleanup error for ${sessionPath}:`, err);
      }
    }
  } catch (err) {
    console.error('[shorts-studio] Error reading shorts-studio directory for cleanup:', err);
  }
}

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'shorts-studio-server',
      configureServer(server) {
        fs.mkdirSync(TEMP_DIR, { recursive: true });
        cleanupOldSessions();
        const serve = sirv(TEMP_DIR, { dev: true, etag: true });
        server.middlewares.use('/temp', serve);
        server.middlewares.use('/api/shorts', shortsStudioMiddleware);
      },
    },
  ],
  server: {
    host: '127.0.0.1',
    watch: {
      ignored: ['**/temp/**', '**/logs/**'],
    },
  },
});
