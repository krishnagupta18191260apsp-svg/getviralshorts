import { useEffect, useRef, useState, type PointerEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Key,
  LoaderCircle,
  Play,
  RefreshCw,
  Sparkles,
  Upload,
  XCircle,
} from 'lucide-react';

type CamMode = 'auto' | 'manual' | 'off';
type JobStatus = 'idle' | 'uploading' | 'uploaded' | 'previewing' | 'ready' | 'running' | 'cancelling' | 'complete' | 'failed' | 'cancelled';
type ManualBox = [number, number, number, number];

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

interface JobResponse {
  id: string;
  status: Exclude<JobStatus, 'idle' | 'uploading' | 'cancelling'>;
  progress: number;
  message: string;
  elapsedMs: number;
  duration?: number;
  rangeStart?: number;
  rangeEnd?: number;
  preview?: PreviewResult;
  outputUrls?: string[];
  warning?: string;
  error?: string;
}

interface CreateSessionResponse {
  id?: string;
  error?: string;
}

interface BoxDrag {
  pointerId: number;
  kind: 'move' | 'resize';
  x: number;
  y: number;
  box: ManualBox;
}

const INITIAL_BOX: ManualBox = [0.7, 0.02, 0.28, 0.3];
const SCENE_TYPES = [
  ['explosion', 'Explosions'],
  ['death', 'Death / wasted'],
  ['shootout', 'Shootouts'],
  ['fight', 'Fights'],
  ['carjack', 'Carjacking'],
  ['crash', 'Crashes'],
  ['chase', 'Police chases'],
  ['bar', 'Bars / clubs'],
  ['romance', 'Romance'],
] as const;

function formatElapsed(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function formatClock(seconds: number): string {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 3600)}:${String(Math.floor(whole / 60) % 60).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`;
}

function parseClock(value: string): number | null {
  const match = value.match(/^(\d{1,2}):([0-5]\d):([0-5]\d)$/);
  if (!match) return null;
  const hours = Number(match[1]);
  if (hours > 3) return null;
  return hours * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function fileExtension(name: string): string {
  const extension = name.match(/\.[^.]+$/)?.[0].toLowerCase();
  return extension && ['.mp4', '.mov', '.mkv', '.webm'].includes(extension) ? extension : '.mp4';
}

export function MakeShortsStudio() {
  const [file, setFile] = useState<File | null>(null);
  const [shortCount, setShortCount] = useState(1);
  const [videoDuration, setVideoDuration] = useState<number | null>(null);
  const [rangeStart, setRangeStart] = useState('0:00:00');
  const [rangeEnd, setRangeEnd] = useState('0:00:00');
  const [scenes, setScenes] = useState<string[]>(['explosion', 'shootout', 'fight', 'crash', 'chase']);
  const [labels, setLabels] = useState('');
  const [language, setLanguage] = useState('');
  const [camMode, setCamMode] = useState<CamMode>('auto');
  const [manualBox, setManualBox] = useState<ManualBox>(INITIAL_BOX);
  const [story, setStory] = useState(true);
  const [sharpFace, setSharpFace] = useState(true);
  const [trimSubs, setTrimSubs] = useState(false);
  const [censor, setCensor] = useState(false);
  const [apiKeyType, setApiKeyType] = useState<'openrouter' | 'groq'>('openrouter');
  const [apiKey, setApiKey] = useState('');
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewIsCurrent, setPreviewIsCurrent] = useState(false);
  const [selectedFormat, setSelectedFormat] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [status, setStatus] = useState<JobStatus>('idle');
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState('');
  const [warning, setWarning] = useState('');
  const [error, setError] = useState('');
  const [outputUrls, setOutputUrls] = useState<string[]>([]);
  const [elapsedMs, setElapsedMs] = useState(0);
  const uploadRef = useRef<XMLHttpRequest | null>(null);
  const pollControllerRef = useRef<AbortController | null>(null);
  const dragRef = useRef<BoxDrag | null>(null);
  const sourceCanvasRef = useRef<HTMLDivElement | null>(null);
  const startedAtRef = useRef(0);
  const lastActionRef = useRef<(() => void) | null>(null);

  const handleRetry = () => {
    setError('');
    if (lastActionRef.current) {
      lastActionRef.current();
    } else if (file) {
      void startUploadAndPreview();
    }
  };

  const busy = status === 'uploading' || status === 'previewing' ||
    status === 'running' || status === 'cancelling';

  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => setElapsedMs(Date.now() - startedAtRef.current), 250);
    return () => window.clearInterval(timer);
  }, [busy]);

  useEffect(() => () => {
    uploadRef.current?.abort();
    pollControllerRef.current?.abort();
  }, []);

  const uploadForPreview = (video: File, options: object): Promise<CreateSessionResponse> =>
    new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      uploadRef.current = request;
      request.open('POST', '/api/shorts/preview');
      request.setRequestHeader('Content-Type', 'application/octet-stream');
      request.setRequestHeader('X-Shorts-Options', JSON.stringify(options));
      request.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          const pct = Math.round((event.loaded / event.total) * 100);
          setProgress(pct);
          setMessage(`Uploading video: ${pct}% (${(event.loaded / (1024 * 1024)).toFixed(1)} / ${(event.total / (1024 * 1024)).toFixed(1)} MB)`);
        } else {
          setMessage('Streaming video to local disk…');
        }
      };
      request.upload.onload = () => {
        setProgress(100);
        setMessage('Upload complete. Checking video length & metadata…');
      };
      request.onload = () => {
        let response: CreateSessionResponse;
        try {
          response = JSON.parse(request.responseText) as CreateSessionResponse;
        } catch {
          reject(new Error(`Local processor returned an invalid response (HTTP ${request.status}).`));
          return;
        }
        if (request.status < 200 || request.status >= 300) {
          reject(new Error(response.error || `Local processor returned HTTP ${request.status}.`));
          return;
        }
        resolve(response);
      };
      request.onerror = () => reject(new Error('Could not reach the localhost Shorts processor.'));
      request.onabort = () => reject(new DOMException('Upload cancelled.', 'AbortError'));
      request.send(video);
    });

  const pollSession = async (id: string, controller: AbortController) => {
    while (!controller.signal.aborted) {
      const response = await fetch(`/api/shorts/${id}`, { signal: controller.signal });
      const job = (await response.json()) as JobResponse;
      if (!response.ok) throw new Error(job.error || `Could not read processing status (HTTP ${response.status}).`);

      setProgress(job.progress);
      setMessage(job.message);
      setWarning(job.warning ?? '');
      setElapsedMs(Math.max(Date.now() - startedAtRef.current, job.elapsedMs));
      if (job.preview) setPreview(job.preview);

      if (job.status === 'uploaded') {
        if (typeof job.duration === 'number' && typeof job.rangeStart === 'number' &&
            typeof job.rangeEnd === 'number') {
          setVideoDuration(job.duration);
          setRangeStart(formatClock(job.rangeStart));
          setRangeEnd(formatClock(job.rangeEnd));
        }
        setProgress(100);
        setMessage(`Video uploaded and verified (${formatClock(job.duration ?? 0)}). Select time slot, then click "Create previews".`);
        setStatus('uploaded');
        return;
      }
      if (job.status === 'ready') {
        setStatus('ready');
        setPreviewIsCurrent(true);
        setSelectedFormat('');
        setOutputUrls([]);
        if (camMode === 'manual') {
          setManualBox(job.preview?.cam ?? manualBox);
        }
        return;
      }
      if (job.status === 'complete') {
        setOutputUrls(job.outputUrls ?? []);
        setStatus('complete');
        setPreviewIsCurrent(true);
        return;
      }
      if (job.status === 'failed') throw new Error(job.error || 'Shorts Studio failed without an error message.');
      if (job.status === 'cancelled') {
        setStatus('cancelled');
        return;
      }
      setStatus(job.status);
      await new Promise((resolve) => window.setTimeout(resolve, 750));
    }
  };

  const beginPolling = async (id: string) => {
    pollControllerRef.current?.abort();
    const controller = new AbortController();
    pollControllerRef.current = controller;
    try {
      await pollSession(id, controller);
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === 'AbortError') return;
      setError(caught instanceof Error ? caught.message : 'Unexpected Shorts Studio error.');
      setStatus('failed');
    } finally {
      if (pollControllerRef.current === controller) pollControllerRef.current = null;
    }
  };

  const startUploadAndPreview = async () => {
    if (!file || busy) return;
    lastActionRef.current = () => void startUploadAndPreview();
    setStatus('uploading');
    setError('');
    setWarning('');
    setSessionId('');
    setVideoDuration(null);
    setRangeStart('0:00:00');
    setRangeEnd('0:00:00');
    setPreview(null);
    setPreviewIsCurrent(false);
    setSelectedFormat('');
    setOutputUrls([]);
    setProgress(0);
    setMessage('Starting streamed upload…');
    setElapsedMs(0);
    startedAtRef.current = Date.now();

    try {
      const result = await uploadForPreview(file, {
        camMode,
        manualBox: camMode === 'manual' ? manualBox : undefined,
        fileExtension: fileExtension(file.name),
      });
      uploadRef.current = null;
      if (!result.id) throw new Error(result.error || 'Local processor did not return a session ID.');
      setSessionId(result.id);
      setStatus('uploading');
      await beginPolling(result.id);
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === 'AbortError') {
        setStatus('cancelled');
        setMessage('Upload cancelled.');
        return;
      }
      setError(caught instanceof Error ? caught.message : 'Could not upload the video.');
      setStatus('failed');
    } finally {
      uploadRef.current = null;
    }
  };

  const postOperation = async (url: string, body: object, nextStatus: 'previewing' | 'running') => {
    if (!sessionId || busy) return;
    setError('');
    setWarning('');
    setOutputUrls([]);
    setProgress(0);
    setElapsedMs(0);
    startedAtRef.current = Date.now();
    setMessage(nextStatus === 'previewing' ? 'Refreshing layout previews…' : 'Starting Shorts generation…');
    setStatus(nextStatus);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const result = (await response.json()) as CreateSessionResponse;
      if (!response.ok) throw new Error(result.error || `Local processor returned HTTP ${response.status}.`);
      await beginPolling(sessionId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not start the Shorts Studio operation.');
      setStatus('failed');
    }
  };

  const parsedRangeStart = parseClock(rangeStart);
  const parsedRangeEnd = parseClock(rangeEnd);
  const validSelectedRange = videoDuration !== null &&
    parsedRangeStart !== null && parsedRangeEnd !== null &&
    parsedRangeStart < parsedRangeEnd && parsedRangeEnd <= videoDuration &&
    parsedRangeEnd - parsedRangeStart >= 30;

  const refreshPreviews = () => {
    if (!sessionId || !validSelectedRange || parsedRangeStart === null || parsedRangeEnd === null) {
      if (!validSelectedRange) setError('Enter a valid start and end in h:mm:ss; choose at least 30 seconds within the video.');
      return;
    }
    lastActionRef.current = () => void refreshPreviews();
    setPreviewIsCurrent(false);
    setSelectedFormat('');
    void postOperation(`/api/shorts/${sessionId}/preview`, {
      camMode,
      manualBox: camMode === 'manual' ? manualBox : undefined,
      rangeStart: parsedRangeStart,
      rangeEnd: parsedRangeEnd,
    }, 'previewing');
  };

  const generateShorts = () => {
    if (!sessionId || !previewIsCurrent || !selectedFormat ||
        parsedRangeStart === null || parsedRangeEnd === null) return;
    lastActionRef.current = () => void generateShorts();
    void postOperation(`/api/shorts/${sessionId}/generate`, {
      shorts: shortCount,
      format: selectedFormat,
      scenes,
      labels: story ? '' : labels.trim(),
      rangeStart: parsedRangeStart,
      rangeEnd: parsedRangeEnd,
      lang: language.trim() || undefined,
      story,
      sharpFace,
      trimSubs,
      censor,
      apiKey: apiKey.trim() || undefined,
      apiKeyType,
    }, 'running');
  };

  const cancelOperation = async () => {
    if (status === 'uploading' && !sessionId) {
      uploadRef.current?.abort();
      setStatus('cancelled');
      setMessage('Upload cancelled.');
      return;
    }
    if (!sessionId) return;
    setStatus('cancelling');
    try {
      const response = await fetch(`/api/shorts/${sessionId}`, { method: 'DELETE' });
      if (!response.ok) {
        const result = (await response.json()) as { error?: string };
        throw new Error(result.error || `Could not cancel the operation (HTTP ${response.status}).`);
      }
      pollControllerRef.current?.abort();
      setStatus('cancelled');
      setMessage('Processing cancelled.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not reach the local processor to cancel.');
      setStatus(preview ? 'ready' : 'failed');
    }
  };

  const toggleScene = (scene: string) => {
    setScenes((selected) => selected.includes(scene)
      ? selected.filter((item) => item !== scene)
      : [...selected, scene]);
  };

  const changeCamMode = (mode: CamMode) => {
    setCamMode(mode);
    setPreviewIsCurrent(false);
    setSelectedFormat('');
    setManualBox(preview?.cam ?? INITIAL_BOX);
  };

  const beginBoxPointer = (event: PointerEvent<HTMLElement>, kind: BoxDrag['kind']) => {
    if (camMode !== 'manual' || !sourceCanvasRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    sourceCanvasRef.current.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      kind,
      x: event.clientX,
      y: event.clientY,
      box: manualBox,
    };
  };

  const moveBoxPointer = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const canvas = sourceCanvasRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !canvas) return;
    const bounds = canvas.getBoundingClientRect();
    const dx = (event.clientX - drag.x) / bounds.width;
    const dy = (event.clientY - drag.y) / bounds.height;
    let next: ManualBox;
    if (drag.kind === 'move') {
      next = [
        Math.max(0, Math.min(1 - drag.box[2], drag.box[0] + dx)),
        Math.max(0, Math.min(1 - drag.box[3], drag.box[1] + dy)),
        drag.box[2],
        drag.box[3],
      ];
    } else {
      next = [
        drag.box[0],
        drag.box[1],
        Math.max(0.06, Math.min(1 - drag.box[0], drag.box[2] + dx)),
        Math.max(0.06, Math.min(1 - drag.box[1], drag.box[3] + dy)),
      ];
    }
    setManualBox(next);
    setPreviewIsCurrent(false);
    setSelectedFormat('');
  };

  const endBoxPointer = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (sourceCanvasRef.current?.hasPointerCapture(event.pointerId)) {
      sourceCanvasRef.current.releasePointerCapture(event.pointerId);
    }
  };

  const previewsReady = Boolean(preview && previewIsCurrent);
  const overlayBox = camMode === 'manual' ? manualBox : preview?.cam ?? manualBox;
  const markRangeChanged = () => {
    setPreviewIsCurrent(false);
    setSelectedFormat('');
    setError('');
  };
  const selectedDuration = validSelectedRange && parsedRangeStart !== null && parsedRangeEnd !== null
    ? formatClock(parsedRangeEnd - parsedRangeStart)
    : '—';

  return (
    <section className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6 sm:py-12">
      <div className="glass-panel rounded-3xl p-5 sm:p-8">
        <div className="mb-7">
          <div className="text-xs font-bold uppercase tracking-[0.22em] text-[#ffb800]">Local FFmpeg · Shorts</div>
          <h1 className="mt-2 font-display text-3xl font-extrabold text-white sm:text-4xl">Shorts Studio</h1>
          <p className="mt-2 max-w-3xl text-sm leading-relaxed text-white/60">
            Upload a gameplay video, compare layout previews, then generate locally with native FFmpeg.
            Videos up to 3 hours are streamed to disk; no browser-side video re-encoding is used.
          </p>
        </div>

        <div className="grid gap-5 md:grid-cols-2">
          <label className="block rounded-2xl border border-white/10 bg-black/20 p-4">
            <span className="mb-2 block text-xs font-bold uppercase tracking-wider text-white/65">Source video · max 3 hours</span>
            <span className="flex items-center gap-3">
              <input
                type="file"
                accept="video/mp4,video/quicktime,video/x-matroska,video/webm,.mp4,.mov,.mkv,.webm"
                disabled={busy}
                onChange={(event) => {
                  const nextFile = event.target.files?.[0] ?? null;
                  setFile(nextFile);
                  setVideoDuration(null);
                  setRangeStart('0:00:00');
                  setRangeEnd('0:00:00');
                  setSessionId('');
                  setPreview(null);
                  setPreviewIsCurrent(false);
                  setSelectedFormat('');
                  setOutputUrls([]);
                  setStatus('idle');
                  setWarning('');
                  setError('');
                  event.target.value = '';
                }}
                className="min-w-0 flex-1 text-xs text-white/70 file:mr-3 file:rounded-lg file:border-0 file:bg-[#ff2a85]/20 file:px-3 file:py-2 file:text-xs file:font-bold file:text-[#ff9ac4]"
              />
              <Upload className="h-4 w-4 shrink-0 text-[#00f0ff]" />
            </span>
            {file && (
              <span className="mt-2 block truncate text-xs text-white/45">
                {file.name} · {(file.size / (1024 * 1024)).toFixed(1)} MB
              </span>
            )}
          </label>

          <label className="block rounded-2xl border border-white/10 bg-black/20 p-4">
            <span className="mb-2 block text-xs font-bold uppercase tracking-wider text-white/65">Number of Shorts</span>
            <select
              value={shortCount}
              disabled={busy}
              onChange={(event) => setShortCount(Number(event.target.value))}
              className="w-full rounded-xl border border-white/10 bg-[#11111a] px-3 py-2.5 text-sm text-white outline-none focus:border-[#ff2a85]/60"
            >
              {[1, 2, 3].map((count) => (
                <option key={count} value={count}>{count} Short{count === 1 ? '' : 's'}</option>
              ))}
            </select>
            <p className="mt-2 text-sm font-semibold text-[#ffcf59]">
              Make one Short at a time for maximum efficiency and best results.
            </p>
          </label>

          <fieldset className="rounded-2xl border border-white/10 bg-black/20 p-4 md:col-span-2">
            <legend className="px-2 text-xs font-bold uppercase tracking-wider text-white/65">Video time slot</legend>
            {videoDuration === null ? (
              <p className="text-sm text-white/50">Upload a video to choose its time range.</p>
            ) : (
              <>
                <div className="mb-4 flex flex-wrap gap-x-6 gap-y-2 text-sm text-white/70">
                  <span>Video length: <strong className="font-mono text-white">{formatClock(videoDuration)}</strong></span>
                  <span>Selected duration: <strong className="font-mono text-white">{selectedDuration}</strong></span>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="text-xs font-semibold text-white/65">
                    Start (h:mm:ss)
                    <input
                      type="text"
                      inputMode="numeric"
                      value={rangeStart}
                      disabled={busy}
                      placeholder="0:00:00"
                      onChange={(event) => {
                        setRangeStart(event.target.value);
                        markRangeChanged();
                      }}
                      className="mt-1.5 w-full rounded-xl border border-white/10 bg-[#11111a] px-3 py-2.5 font-mono text-sm text-white outline-none focus:border-[#ff2a85]/60"
                    />
                  </label>
                  <label className="text-xs font-semibold text-white/65">
                    End (h:mm:ss)
                    <input
                      type="text"
                      inputMode="numeric"
                      value={rangeEnd}
                      disabled={busy}
                      placeholder="0:00:00"
                      onChange={(event) => {
                        setRangeEnd(event.target.value);
                        markRangeChanged();
                      }}
                      className="mt-1.5 w-full rounded-xl border border-white/10 bg-[#11111a] px-3 py-2.5 font-mono text-sm text-white outline-none focus:border-[#ff2a85]/60"
                    />
                  </label>
                </div>
                <div className="mt-4 grid gap-4 sm:grid-cols-2">
                  <label className="text-xs font-semibold text-white/65">
                    Start position
                    <input
                      type="range"
                      min={0}
                      max={Math.max(0, (parsedRangeEnd ?? videoDuration) - 30)}
                      step={1}
                      value={Math.min(parsedRangeStart ?? 0, Math.max(0, (parsedRangeEnd ?? videoDuration) - 30))}
                      disabled={busy}
                      onChange={(event) => {
                        setRangeStart(formatClock(Number(event.target.value)));
                        markRangeChanged();
                      }}
                      className="mt-2 block w-full accent-[#ff2a85]"
                    />
                  </label>
                  <label className="text-xs font-semibold text-white/65">
                    End position
                    <input
                      type="range"
                      min={Math.min(Math.floor(videoDuration), (parsedRangeStart ?? 0) + 30)}
                      max={Math.floor(videoDuration)}
                      step={1}
                      value={Math.min(
                        Math.floor(videoDuration),
                        Math.max(Math.min(videoDuration, (parsedRangeStart ?? 0) + 30), parsedRangeEnd ?? Math.floor(videoDuration)),
                      )}
                      disabled={busy}
                      onChange={(event) => {
                        setRangeEnd(formatClock(Number(event.target.value)));
                        markRangeChanged();
                      }}
                      className="mt-2 block w-full accent-[#00f0ff]"
                    />
                  </label>
                </div>
                {!validSelectedRange && (
                  <p className="mt-3 text-xs font-semibold text-red-200">
                    Enter valid h:mm:ss values within the video and select at least 30 seconds.
                  </p>
                )}
              </>
            )}
            <p className="mt-4 text-sm leading-relaxed text-white/65">
              For best results, select 30–60 minutes of the most exciting footage. Select at least 10 minutes if possible.
            </p>
          </fieldset>

          <label className="block rounded-2xl border border-white/10 bg-black/20 p-4">
            <span className="mb-2 block text-xs font-bold uppercase tracking-wider text-white/65">Speech language</span>
            <select
              value={language}
              disabled={busy}
              onChange={(event) => setLanguage(event.target.value)}
              className="w-full rounded-xl border border-white/10 bg-[#11111a] px-3 py-2.5 text-sm text-white outline-none focus:border-[#ff2a85]/60"
            >
              <option value="">Detect automatically</option>
              <option value="en">English</option>
              <option value="hi">Hindi</option>
              <option value="es">Spanish</option>
              <option value="fr">French</option>
              <option value="de">German</option>
            </select>
          </label>

          <label className="block rounded-2xl border border-white/10 bg-black/20 p-4 md:col-span-2">
            <span className="mb-2 block text-xs font-bold uppercase tracking-wider text-white/65">
              Custom hook labels {story ? '(disabled in Story Mode)' : '(optional)'}
            </span>
            <textarea
              value={labels}
              disabled={busy || story}
              onChange={(event) => setLabels(event.target.value)}
              placeholder={story ? 'Story Mode automatically writes a unique hook for each clip (up to 7 clips per Short).' : 'Separate labels with | or put one per line.'}
              rows={2}
              className="w-full resize-y rounded-xl border border-white/10 bg-[#11111a] px-3 py-2.5 text-sm text-white outline-none placeholder:text-white/30 focus:border-[#ff2a85]/60 disabled:cursor-not-allowed disabled:opacity-50"
            />
            <span className="mt-2 block text-xs text-white/50">
              {story
                ? 'In Story Mode, custom hook labels are omitted so AI creates an accurate hook for every clip in the story.'
                : 'Optional. Hint: These hook texts appear as animated banner overlays directly on each clip in the Short.'}
            </span>
          </label>

          <fieldset className="rounded-2xl border border-[#ff2a85]/30 bg-[#ff2a85]/[0.04] p-4 md:col-span-2">
            <legend className="flex items-center gap-1.5 px-2 text-xs font-bold uppercase tracking-wider text-[#ff9ac4]">
              <Sparkles className="h-3.5 w-3.5" />
              Story Mode & Enhancements
            </legend>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex items-start gap-2.5 rounded-xl border border-white/10 bg-black/25 p-3 text-sm text-white/85">
                <input
                  type="checkbox"
                  checked={story}
                  disabled={busy}
                  onChange={(event) => setStory(event.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-[#ff2a85]"
                />
                <span>
                  <strong className="block text-white">Story Mode</strong>
                  <span className="text-xs text-white/55">One connected incident, up to 7 clips, AI hook on each clip.</span>
                </span>
              </label>

              <label className="flex items-start gap-2.5 rounded-xl border border-white/10 bg-black/25 p-3 text-sm text-white/85">
                <input
                  type="checkbox"
                  checked={sharpFace}
                  disabled={busy}
                  onChange={(event) => setSharpFace(event.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-[#ff2a85]"
                />
                <span>
                  <strong className="block text-white">Clean close-ups</strong>
                  <span className="text-xs text-white/55">Prevents blurry full-screen face cam zoom in dynamic mode.</span>
                </span>
              </label>

              <label className="flex items-start gap-2.5 rounded-xl border border-white/10 bg-black/25 p-3 text-sm text-white/85">
                <input
                  type="checkbox"
                  checked={trimSubs}
                  disabled={busy}
                  onChange={(event) => setTrimSubs(event.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-[#ff2a85]"
                />
                <span>
                  <strong className="block text-white">Hide game subtitles</strong>
                  <span className="text-xs text-white/55">Trims 8% from the bottom of gameplay to hide baked-in subtitles.</span>
                </span>
              </label>

              <label className="flex items-start gap-2.5 rounded-xl border border-white/10 bg-black/25 p-3 text-sm text-white/85">
                <input
                  type="checkbox"
                  checked={censor}
                  disabled={busy}
                  onChange={(event) => setCensor(event.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-[#ff2a85]"
                />
                <span>
                  <strong className="block text-white">Censor captions</strong>
                  <span className="text-xs text-white/55">Masks swear words in captions and hooks (audio stays untouched).</span>
                </span>
              </label>
            </div>

            {story && (
              <div className="mt-4 rounded-xl border border-white/10 bg-black/30 p-3.5">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-white/75">
                    <Key className="h-3.5 w-3.5 text-[#00f0ff]" />
                    AI Provider Key (Groq or OpenRouter)
                  </span>
                  <div className="flex items-center gap-2 text-xs">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setApiKeyType('openrouter')}
                      className={`rounded-lg px-2.5 py-1 font-semibold transition ${
                        apiKeyType === 'openrouter'
                          ? 'bg-[#00f0ff]/20 text-[#a2fbff] ring-1 ring-[#00f0ff]/40'
                          : 'bg-white/5 text-white/55 hover:text-white'
                      }`}
                    >
                      OpenRouter
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setApiKeyType('groq')}
                      className={`rounded-lg px-2.5 py-1 font-semibold transition ${
                        apiKeyType === 'groq'
                          ? 'bg-[#00f0ff]/20 text-[#a2fbff] ring-1 ring-[#00f0ff]/40'
                          : 'bg-white/5 text-white/55 hover:text-white'
                      }`}
                    >
                      Groq
                    </button>
                  </div>
                </div>
                <input
                  type="password"
                  autoComplete="off"
                  value={apiKey}
                  disabled={busy}
                  onChange={(event) => {
                    const val = event.target.value;
                    setApiKey(val);
                    if (val.trim().startsWith('gsk_')) setApiKeyType('groq');
                    else if (val.trim().startsWith('sk-or-')) setApiKeyType('openrouter');
                  }}
                  placeholder={`Optional if ${apiKeyType === 'groq' ? 'GROQ_API_KEY' : 'OPENROUTER_API_KEY'} is already set in your server environment`}
                  className="w-full rounded-xl border border-white/10 bg-[#11111a] px-3 py-2 text-sm text-white outline-none placeholder:text-white/30 focus:border-[#00f0ff]/60"
                />
                <p className="mt-2 text-xs leading-relaxed text-amber-200/80">
                  Note: Only speech transcript text is sent online in Story Mode (to {apiKeyType === 'groq' ? 'Groq' : 'OpenRouter'}). Your key is passed only via process environment to Python and is never written to command arguments, logs, or files.
                </p>
              </div>
            )}
          </fieldset>

          <fieldset className="rounded-2xl border border-white/10 bg-black/20 p-4 md:col-span-2">
            <legend className="px-2 text-xs font-bold uppercase tracking-wider text-white/65">Scene types to find</legend>
            <p className="mb-3 text-xs text-white/40">Uncheck all to select moments using speech and audio only.</p>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {SCENE_TYPES.map(([value, label]) => (
                <label key={value} className="flex items-center gap-2 text-sm text-white/70">
                  <input
                    type="checkbox"
                    checked={scenes.includes(value)}
                    disabled={busy}
                    onChange={() => toggleScene(value)}
                    className="h-4 w-4 accent-[#ff2a85]"
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>

          <div className="rounded-2xl border border-white/10 bg-black/20 p-4 md:col-span-2">
            <label className="mb-3 block text-xs font-bold uppercase tracking-wider text-white/65" htmlFor="shorts-studio-cam-mode">
              Face cam
            </label>
            <select
              id="shorts-studio-cam-mode"
              value={camMode}
              disabled={busy}
              onChange={(event) => changeCamMode(event.target.value as CamMode)}
              className="w-full rounded-xl border border-white/10 bg-[#11111a] px-3 py-2.5 text-sm text-white outline-none focus:border-[#ff2a85]/60 md:max-w-xs"
            >
              <option value="auto">Auto-detected</option>
              <option value="manual">Manual box</option>
              <option value="off">Off</option>
            </select>
            {camMode === 'manual' && (
              <p className="mt-3 text-xs text-white/50">
                Drag the box over the face cam and use its lower-right handle to resize, then refresh previews.
              </p>
            )}
          </div>
        </div>

        <div className="mt-6 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void startUploadAndPreview()}
            disabled={!file || busy}
            className={`${
              status === 'uploaded' || preview
                ? 'inline-flex items-center gap-2 rounded-xl border border-white/15 bg-white/[0.06] px-4 py-3 text-sm font-semibold text-white/80 hover:bg-white/10'
                : 'studio-button-gradient inline-flex items-center gap-2 rounded-xl px-5 py-3 text-sm font-bold text-white'
            } disabled:cursor-not-allowed disabled:opacity-45`}
          >
            <Upload className="h-4 w-4" />
            {sessionId ? 'Re-upload video' : 'Upload video'}
          </button>
          {sessionId && (preview || status === 'uploaded') && (
            <button
              type="button"
              onClick={refreshPreviews}
              disabled={busy || !validSelectedRange}
              className={`${
                status === 'uploaded' && !preview
                  ? 'studio-button-gradient inline-flex items-center gap-2 rounded-xl px-5 py-3 text-sm font-bold text-white shadow-[0_0_24px_rgba(255,42,133,0.35)]'
                  : 'inline-flex items-center gap-2 rounded-xl border border-white/15 bg-white/[0.06] px-4 py-3 text-sm font-semibold text-white/80 hover:bg-white/10'
              } disabled:cursor-not-allowed disabled:opacity-45`}
            >
              <RefreshCw className="h-4 w-4" />
              {status === 'uploaded' && !preview
                ? 'Create previews'
                : camMode === 'manual'
                  ? 'Apply box & refresh previews'
                  : 'Refresh previews'}
            </button>
          )}
          {warning && (
          <div className="mt-5 rounded-xl border border-amber-400/40 bg-amber-500/15 p-4 text-sm text-amber-100" role="status">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
              <div>
                <strong className="block text-amber-200">Story Mode warning</strong>
                <span className="mt-1 block whitespace-pre-wrap break-words text-amber-100/90">{warning}</span>
              </div>
            </div>
          </div>
        )}

        {error && (
            <button
              type="button"
              onClick={handleRetry}
              className="inline-flex items-center gap-2 rounded-xl border border-red-400/40 bg-red-500/20 px-4 py-3 text-sm font-bold text-red-200 hover:bg-red-500/30"
            >
              <RefreshCw className="h-4 w-4" />
              Retry
            </button>
          )}
          {busy && (
            <button
              type="button"
              onClick={() => void cancelOperation()}
              className="inline-flex items-center gap-2 rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-3 text-sm font-semibold text-red-200 hover:bg-red-500/20"
            >
              <XCircle className="h-4 w-4" />
              Cancel
            </button>
          )}
          <button
            type="button"
            onClick={generateShorts}
            disabled={!sessionId || !validSelectedRange || !previewsReady || !selectedFormat || busy}
            className="studio-button-gradient inline-flex items-center gap-2 rounded-xl px-5 py-3 text-sm font-bold text-white disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Play className="h-4 w-4 fill-current" />
            Generate Shorts
          </button>
        </div>

        {(busy || status === 'cancelled' || status === 'uploaded') && (
          <div
            className={`mt-6 rounded-2xl border p-4 ${
              status === 'uploaded'
                ? 'border-emerald-400/30 bg-emerald-500/10'
                : 'border-white/10 bg-black/25'
            }`}
            aria-live="polite"
          >
            <div className="mb-2 flex items-center justify-between gap-3 text-xs">
              <span className="flex min-w-0 items-center gap-2 text-white/75">
                {busy ? (
                  <LoaderCircle className="h-4 w-4 shrink-0 animate-spin text-[#00f0ff]" />
                ) : status === 'uploaded' ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                ) : (
                  <XCircle className="h-4 w-4 shrink-0 text-amber-300" />
                )}
                <span className={`truncate ${status === 'uploaded' ? 'font-semibold text-emerald-200' : ''}`}>
                  {message}
                </span>
              </span>
              <span className="shrink-0 font-mono text-white/50">{formatElapsed(elapsedMs)}</span>
            </div>
            {status !== 'uploaded' && (
              <>
                <div className="h-2 overflow-hidden rounded-full bg-white/10">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-[#ff2a85] to-[#00f0ff] transition-[width] duration-300"
                    style={{ width: `${Math.min(100, Math.max(progress, status === 'uploading' ? 1 : 0))}%` }}
                  />
                </div>
                <div className="mt-1 text-right text-[11px] text-white/40">{Math.round(progress)}%</div>
              </>
            )}
          </div>
        )}

        {warning && (
          <div className="mt-5 rounded-xl border border-amber-400/40 bg-amber-500/15 p-4 text-sm text-amber-100" role="status">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
              <div>
                <strong className="block text-amber-200">Story Mode warning</strong>
                <span className="mt-1 block whitespace-pre-wrap break-words text-amber-100/90">{warning}</span>
              </div>
            </div>
          </div>
        )}

        {error && (
          <div className="mt-5 rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-100" role="alert">
            <div className="flex items-start justify-between gap-3">
              <div>
                <strong className="block">Shorts Studio could not continue</strong>
                <span className="mt-1 block whitespace-pre-wrap break-words text-red-100/80">{error}</span>
                <span className="mt-2 block text-xs text-red-100/50">Check that ffmpeg, ffprobe, and the project .venv are installed, then retry.</span>
              </div>
              <button
                type="button"
                onClick={handleRetry}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-red-400/40 bg-red-500/20 px-3 py-1.5 text-xs font-bold text-red-200 hover:bg-red-500/30"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Retry
              </button>
            </div>
          </div>
        )}

        {preview && (
          <div className="mt-8 space-y-5">
            <div>
              <h2 className="text-lg font-bold text-white">Source frame & face cam</h2>
              <p className="mt-1 text-xs text-white/45">
                {preview.sourceWidth}×{preview.sourceHeight} source · {preview.cam ? 'Face cam box detected' : 'No face cam box selected'}
                {!previewIsCurrent && ' · Preview is out of date; refresh before generating.'}
              </p>
              <div
                ref={sourceCanvasRef}
                className="relative mx-auto mt-3 w-full max-w-2xl overflow-hidden rounded-xl border border-white/15 bg-black"
                style={{ aspectRatio: `${preview.sourceWidth} / ${preview.sourceHeight}`, touchAction: 'none' }}
                onPointerMove={moveBoxPointer}
                onPointerUp={endBoxPointer}
                onPointerCancel={endBoxPointer}
              >
                <img
                  src={preview.sourceUrl}
                  alt="Original video frame used to position the face cam"
                  className="absolute inset-0 h-full w-full object-fill"
                  draggable={false}
                />
                {(camMode === 'manual' || preview.cam) && (
                  <div
                    className={`absolute border-2 ${camMode === 'manual' ? 'cursor-move border-[#00f0ff]' : 'pointer-events-none border-emerald-300'}`}
                    style={{
                      left: `${overlayBox[0] * 100}%`,
                      top: `${overlayBox[1] * 100}%`,
                      width: `${overlayBox[2] * 100}%`,
                      height: `${overlayBox[3] * 100}%`,
                      touchAction: 'none',
                    }}
                    onPointerDown={(event) => beginBoxPointer(event, 'move')}
                  >
                    {camMode === 'manual' && (
                      <>
                        <span className="absolute -left-px -top-6 rounded bg-[#00f0ff] px-1.5 py-0.5 text-[10px] font-bold text-black">
                          Drag face cam
                        </span>
                        <button
                          type="button"
                          aria-label="Resize face cam box"
                          className="absolute -bottom-2 -right-2 h-5 w-5 cursor-nwse-resize rounded border-2 border-black bg-[#00f0ff]"
                          onPointerDown={(event) => beginBoxPointer(event, 'resize')}
                        />
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div>
              <h2 className="text-lg font-bold text-white">Choose a format preview</h2>
              <p className="mt-1 text-xs text-white/45">Select one image. Generate stays disabled until a current preview is selected.</p>
              <div className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {preview.formats.map((format) => (
                  <button
                    key={format.id}
                    type="button"
                    disabled={!previewIsCurrent || busy}
                    onClick={() => setSelectedFormat(format.id)}
                    aria-pressed={selectedFormat === format.id}
                    className={`overflow-hidden rounded-xl border text-left transition ${
                      selectedFormat === format.id
                        ? 'border-[#00f0ff] ring-2 ring-[#00f0ff]/40'
                        : 'border-white/10 hover:border-white/30'
                    } disabled:cursor-not-allowed disabled:opacity-50`}
                  >
                    <img src={format.url} alt={`${format.label} format preview`} className="aspect-[9/16] w-full bg-black object-contain" />
                    <span className="block px-3 py-2.5 text-sm font-semibold text-white/85">{format.label}</span>
                    <span className="block px-3 pb-3 text-xs text-white/45">{format.id}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {status === 'complete' && outputUrls.length > 0 && (
          <div className="mt-8 space-y-5">
            <div className="flex items-center gap-2 text-sm font-bold text-emerald-200">
              <CheckCircle2 className="h-5 w-5" />
              {outputUrls.length} Short{outputUrls.length === 1 ? '' : 's'} ready in {formatElapsed(elapsedMs)}
            </div>
            {outputUrls.map((url, index) => (
              <div key={url} className="rounded-2xl border border-emerald-400/20 bg-emerald-500/[0.04] p-4 sm:p-5">
                <div className="mb-3 text-sm font-semibold text-white/80">Short {index + 1}</div>
                <video
                  src={url}
                  controls
                  playsInline
                  className="mx-auto max-h-[72vh] w-full rounded-xl bg-black object-contain"
                />
                <a
                  href={url}
                  download={url.split('/').pop() || `short-${index + 1}.mp4`}
                  className="mt-4 inline-flex items-center gap-2 rounded-xl border border-[#00f0ff]/30 bg-[#00f0ff]/10 px-4 py-2.5 text-sm font-bold text-[#a2fbff] hover:bg-[#00f0ff]/20"
                >
                  <Download className="h-4 w-4" />
                  Download Short {index + 1}
                </a>
              </div>
            ))}
            <p className="text-xs text-white/40">Each generation gets a unique output folder; previous Shorts are kept.</p>
          </div>
        )}

        <p className="mt-8 border-t border-white/10 pt-5 text-center text-sm text-white/55">
          Tip: make one Short at a time for the best results.
        </p>
      </div>
    </section>
  );
}
