#!/usr/bin/env python3
"""Hook-packed 1080x1920 Shorts from videos up to 3 hours long.

Usage: python shorts_studio_fast.py VIDEO [--start 0:00:00 --end 1:00:00] ...
       python shorts_studio_fast.py VIDEO --preview FOLDER      (see the 5 formats first)
       python shorts_studio_fast.py VIDEO --format split_top [--shorts 1-3] [--cam x,y,w,h | --nocam]
Make one Short at a time for maximum efficiency and best results.
       --cam is the face cam box as fractions of the frame, e.g. 0,0,0.25,0.3
Needs: ffmpeg, Pillow, numpy. Optional: faster-whisper (captions),
opencv (find cam), torch + transformers (scene detection).
"""
import argparse, concurrent.futures, difflib, functools, hashlib, json, math, os, random, re, subprocess, sys, tempfile, time, wave
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps

W, H, FPS = 1080, 1920, 30
MAX_HOURS = 3
MAX_DURATION_SECONDS = MAX_HOURS * 3600
PANEL_H = 640
HOOKS = 7            # every Short gets as many hooks as the video allows, up to this
MAX_SHORTS = 3
CACHE = os.path.expanduser("~/.cache/shorts_studio")
THREADS = max(2, (os.cpu_count() or 4) - 2)
WORKERS = max(1, min(4, (os.cpu_count() or 2) // 2))      # hooks rendered at once
FORMATS = {
    "split_top":    "Face cam on top, gameplay below (recommended)",
    "split_bottom": "Gameplay on top, face cam below",
    "bubble":       "Moving round face cam over gameplay",
    "card":         "Swinging face cam card over gameplay",
    "dynamic":      "Changes layout on every hook",
    "gameplay":     "Gameplay only",
}
LABELS = ["WAIT FOR IT", "WATCH THIS", "HOLD ON...", "LOOK AT THIS", "ONE MORE", "LAST ONE"]
# text colour, highlight colour, outline, highlight box (or None), tilt, motion
STYLES = [
    ("white",   "#FFE600", "black",   None,      -3, "pop"),
    ("white",   "white",   "black",   "#FF2E88",  0, "slide"),
    ("#00F0FF", "white",   "#10002B", None,       4, "bounce"),
    ("white",   "#39FF14", "black",   None,       0, "shake"),
    ("#FFE600", "black",   "black",   "#FFE600", -2, "pop"),
    ("white",   "#FF3B30", "black",   None,       2, "bounce"),
]
FONTS = ["/System/Library/Fonts/Supplemental/Impact.ttf",
         "/System/Library/Fonts/Supplemental/Arial Black.ttf",
         "/usr/share/fonts/truetype/google-fonts/Poppins-Bold.ttf",
         "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"]
FONT = next((f for f in FONTS if os.path.exists(f)), None)

def run(cmd):
    return subprocess.run(cmd, check=True, capture_output=True).stdout

def probe(path):
    out = run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
               "stream=width,height:format=duration", "-of", "default=nw=1", path]).decode()
    d = dict(line.split("=", 1) for line in out.split())
    return int(d["width"]), int(d["height"]), float(d["duration"])

HYPE = re.compile(r"\b(oh+|no+|what|bro|wait|look|crazy|insane|run|help|stop|how|why|omg|"
                  r"god|damn|holy|police|cops|boom|dead|die|yo|nah|bruh|arre|bhai)\b", re.I)

def loud_candidates(path, duration, limit):
    """Stream the audio (safe for 3 hour files) and return standout loud moments."""
    rate, step = 8000, 0.25
    n = int(rate * step)
    p = subprocess.Popen(["ffmpeg", "-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", str(rate),
                          "-f", "s16le", "-"], stdout=subprocess.PIPE)
    levels = []
    total_samples = max(1, math.ceil(duration / step))
    progress_step = max(1, total_samples // 20)
    while True:
        raw = p.stdout.read(n * 2)
        if len(raw) < n * 2:
            break
        a = np.frombuffer(raw, np.int16).astype(np.float32)
        levels.append(float(np.sqrt(np.mean(a * a))))
        if len(levels) % progress_step == 0 or len(levels) == total_samples:
            progress("audio", min(len(levels), total_samples), total_samples)
    if p.wait() or not levels:
        sys.exit("Could not read the audio. The video needs a sound track.")
    lv = np.array(levels)
    total = np.concatenate([[0], np.cumsum(lv)])
    idx = np.arange(len(lv))
    lo = np.maximum(0, idx - 80)
    base = np.where(idx > lo, (total[idx] - total[lo]) / np.maximum(1, idx - lo), lv)
    score = lv * lv / (base + 300)
    chosen = []
    for i in np.argsort(score)[::-1]:
        t = float(i * step)
        if 7 <= t <= duration - 7 and all(abs(t - c[1]) > 20 for c in chosen):
            chosen.append((float(score[i]), t))
            if len(chosen) == limit:
                break
    return chosen

# scene name: (what the picture shows, banner text)
SCENES = {
    "explosion": ("a big explosion with fire in a video game", "BOOM!"),
    "death":     ("a video game death screen saying wasted", "HE DIDN'T MAKE IT"),
    "shootout":  ("a video game character shooting a gun at someone", "SHOOTOUT!"),
    "fight":     ("video game characters fist fighting", "IT'S ON!"),
    "carjack":   ("a video game character pulling a driver out of a car", "HE TOOK THE CAR"),
    "crash":     ("a car crash or burning car in a video game", "THAT CRASH..."),
    "chase":     ("police cars chasing a car in a video game", "COPS ARE HERE"),
    "bar":       ("inside a bar or nightclub in a video game", "NIGHT OUT..."),
    "romance":   ("two fully dressed video game characters on a romantic date", "DATE NIGHT?"),
}
PLAIN = ["ordinary video game walking or driving", "a video game menu or loading screen",
         "a person talking to a webcam"]
UNSAFE = ["nudity", "an explicit sex scene"]

def load_scene_model():
    """CLIP matches pictures to descriptions. Returns frames -> list of probabilities."""
    try:
        import torch
        from transformers import CLIPModel, CLIPProcessor
        name = "openai/clip-vit-base-patch32"
        model, proc = CLIPModel.from_pretrained(name).eval(), CLIPProcessor.from_pretrained(name)
    except Exception as e:
        print(f"Scene detection off ({type(e).__name__}). Using sound and speech only.")
        return None
    texts = [v[0] for v in SCENES.values()] + PLAIN + UNSAFE
    def classify(images):
        with torch.no_grad():
            inputs = proc(text=texts, images=images, return_tensors="pt", padding=True)
            return model(**inputs).logits_per_image.softmax(dim=1).tolist()
    return classify

def grab(path, t):
    raw = run(["ffmpeg", "-v", "error", "-ss", f"{t:.2f}", "-i", path, "-frames:v", "1",
               "-vf", "scale=336:336", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
    return Image.frombytes("RGB", (336, 336), raw) if len(raw) == 336 * 336 * 3 else None

def look(classify, path, times, wanted):
    """Return (best wanted scene, its confidence, unsafe confidence) over some frames."""
    if classify is None:
        return None, 0.0, 0.0
    images = [im for im in (grab(path, t) for t in times) if im]
    if not images:
        return None, 0.0, 0.0
    names = list(SCENES)
    best, conf, unsafe = None, 0.0, 0.0
    for probs in classify(images):
        unsafe = max(unsafe, sum(probs[-len(UNSAFE):]))
        for i, name in enumerate(names):
            if name in wanted and probs[i] > conf:
                best, conf = name, probs[i]
    return (best, conf, unsafe) if conf >= 0.4 else (None, 0.0, unsafe)

def seconds(text):
    """Accepts 90, 1:30 or 1:02:30."""
    total = 0.0
    try:
        for part in str(text).split(":"):
            total = total * 60 + float(part)
    except ValueError:
        sys.exit(f"Bad time: {text}. Use h:mm:ss.")
    return total

def clock(t):
    return f"{int(t // 3600)}:{int(t // 60 % 60):02d}:{int(t % 60):02d}"

def progress(stage, done, total):
    print(f"PROGRESS {stage} {done}/{total}", flush=True)

def validate_range(start, end, duration):
    if not all(math.isfinite(value) for value in (start, end, duration)):
        raise ValueError("Start, end, and video duration must be finite values.")
    if start < 0 or start >= end or end > duration:
        raise ValueError("Start must be before end and both times must be inside the video.")
    if end - start < 30:
        raise ValueError("Select at least 30 seconds.")

def prepare(path, start, end, duration):
    """Cut out the chosen range as H.264, once. Everything else only reads this file."""
    codec = run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                 "stream=codec_name", "-of", "csv=p=0", path]).decode().strip()
    whole = start <= 0 and end >= duration - 1
    if codec == "h264" and whole:
        progress("prepare", 1, 1)
        return path
    info = os.stat(path)
    key = hashlib.sha1(
        f"accurate-range-v2|{path}|{info.st_size}|{info.st_mtime}|{start}|{end}".encode()
    ).hexdigest()[:16]
    os.makedirs(CACHE, exist_ok=True)
    work = os.path.join(CACHE, key + ".mp4")
    if os.path.exists(work):
        os.utime(work)
        progress("prepare", 1, 1)
        return work
    old = sorted((os.path.join(CACHE, f) for f in os.listdir(CACHE) if f.endswith(".mp4")),
                 key=os.path.getmtime, reverse=True)
    for f in old[2:]:
        os.remove(f)
    base = ["ffmpeg", "-v", "error", "-y", "-ss", f"{start:.3f}", "-i", path, "-t", f"{end - start:.3f}",
            "-map", "0:v:0", "-map", "0:a:0?"]
    part = work + ".part.mp4"
    print(f"Preparing the selected {end - start:.0f}-second range as H.264 (one time)...", flush=True)
    audio = ["-c:a", "aac", "-b:a", "192k"]
    choices = [["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"] + audio]
    if sys.platform == "darwin":
        choices.insert(0, ["-c:v", "h264_videotoolbox", "-q:v", "70", "-pix_fmt", "yuv420p"] + audio)
    for n, choice in enumerate(choices):
        command = base + choice + ["-progress", "pipe:1", "-nostats", part]
        process = subprocess.Popen(
            command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1
        )
        last_percent = -1
        output = []
        for line in process.stdout:
            line = line.strip()
            if line.startswith("out_time_us="):
                try:
                    elapsed = int(line.partition("=")[2]) / 1_000_000
                except ValueError:
                    continue
                percent = min(99, int(100 * elapsed / max(1, end - start)))
                if percent > last_percent:
                    progress("prepare", percent, 100)
                    last_percent = percent
            elif line and not line.startswith(("frame=", "fps=", "stream_", "bitrate=", "total_size=",
                                                "out_time=", "dup_frames=", "drop_frames=", "speed=",
                                                "progress=")):
                output.append(line)
        code = process.wait()
        if code == 0:
            break
        if n == len(choices) - 1:
            sys.exit("Could not prepare the selected video range: " + " ".join(output[-8:]))
    os.replace(part, work)
    progress("prepare", 1, 1)
    return work

def cached(work, name, compute):
    """Remember slow results, so a second run on the same range skips them."""
    info = os.stat(work) if work.startswith(CACHE) is False else None
    stamp = f"{work}|{info.st_size}|{info.st_mtime}" if info else work
    folder = os.path.join(CACHE, "analysis", hashlib.sha1(stamp.encode()).hexdigest()[:16])
    file = os.path.join(folder, name + ".json")
    if os.path.exists(file):
        with open(file) as fh:
            return json.load(fh)
    value = compute()
    os.makedirs(folder, exist_ok=True)
    with open(file + ".part", "w") as fh:
        json.dump(value, fh)
    os.replace(file + ".part", file)
    return value

def load_model():
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        print("faster-whisper not installed: no captions, loudness only.")
        return None
    return WhisperModel("small", device="cpu", compute_type="int8", cpu_threads=THREADS)

def transcribe_window(model, path, start, length, lang):
    if model is None:
        return []
    with tempfile.TemporaryDirectory() as tmp:
        wav = os.path.join(tmp, "a.wav")
        run(["ffmpeg", "-v", "error", "-y", "-ss", f"{start:.3f}", "-t", f"{length:.3f}",
             "-i", path, "-vn", "-ac", "1", "-ar", "16000", wav])
        parts, _ = model.transcribe(wav, word_timestamps=True, vad_filter=True, language=lang,
                                    condition_on_previous_text=False)
        return [(start + w.start, start + w.end, w.word.strip())
                for s in parts for w in (s.words or []) if w.word.strip()]

def sentences(words):
    out, cur = [], []
    for w in words:
        if cur and (w[0] - cur[-1][1] > 0.4 or cur[-1][2][-1] in ".?!"):
            out.append(cur)
            cur = []
        cur.append(w)
    return out + ([cur] if cur else [])

def build_moment(loud, peak, words, top):
    """Score a candidate from sound and speech, and cut it between sentences."""
    start, end = peak - 3.0, peak + 2.0
    text = " ".join(w[2] for w in words)
    score = 2.0 * loud / top
    label = None
    sents = sentences(words)
    if sents:
        def worth(s):
            t = " ".join(w[2] for w in s)
            near = max(0, 1 - abs((s[0][0] + s[-1][1]) / 2 - peak) / 6)
            return len(HYPE.findall(t)) + 1.5 * ("!" in t) + 1.2 * ("?" in t) + 2 * near
        best = max(range(len(sents)), key=lambda i: worth(sents[i]))
        i = j = best
        while i > 0 and sents[j][-1][1] - sents[i - 1][0][0] <= 7 and sents[j][-1][1] - sents[i][0][0] < 4:
            i -= 1
        while j < len(sents) - 1 and sents[j + 1][-1][1] - sents[i][0][0] <= 7 and sents[j][-1][1] - sents[i][0][0] < 5:
            j += 1
        start, end = sents[i][0][0] - 0.15, sents[j][-1][1] + 0.35
        quote = [w[2] for w in sents[best]]
        label = " ".join(quote[:5]).upper().rstrip(".,") + ("..." if len(quote) > 5 else "")
        score += min(2.0, 0.35 * len(HYPE.findall(text))) + 0.4 * min(3, text.count("!"))
        score += 0.4 * min(2, text.count("?")) + min(0.8, len(words) / 30)
    start = max(0, start)
    length = min(8.0, max(3.5, end - start))
    return {"score": score, "start": start, "dur": round(length * FPS) / FPS,
            "peak": min(max(peak - start, 0.8), length - 1.0), "text": text.lower(), "label": label,
            "words": [(w[0] - start, w[1] - start, w[2].upper()) for w in words
                      if w[0] >= start - 0.05 and w[1] <= start + length + 0.1]}

def fingerprint(path, t):
    raw = run(["ffmpeg", "-v", "error", "-ss", f"{t:.2f}", "-i", path, "-frames:v", "1",
               "-vf", "scale=32:18", "-f", "rawvideo", "-pix_fmt", "gray", "-"])
    if len(raw) != 32 * 18:
        return None
    return np.frombuffer(raw, np.uint8).astype(np.int16)

def is_repeat(m, kept):
    """Same time range, same words, or nearly the same picture as a kept moment."""
    for k in kept:
        if m["start"] < k["start"] + k["dur"] + 8 and k["start"] < m["start"] + m["dur"] + 8:
            return True
        if len(m["text"]) > 30 and difflib.SequenceMatcher(None, m["text"], k["text"]).ratio() > 0.8:
            return True
        diffs = [min((np.mean(np.abs(x - y)) for y in k["prints"] if y is not None), default=255)
                 for x in m["prints"] if x is not None and x.std() > 8]
        if sum(d < 7 for d in diffs) >= 2:
            return True
    return False

def select_moments(path, duration, shorts, hooks, lang, wanted):
    need = shorts * hooks
    cands = loud_candidates(path, duration, min(100, max(12, need * 2)))
    if not cands:
        sys.exit("Video is too short (needs at least 20 seconds).")
    print(f"Checking {len(cands)} candidate moments...", flush=True)
    top = max(c[0] for c in cands) or 1
    if wanted:
        progress("scenes", 0, 1)
    classify = load_scene_model() if wanted else None
    if classify:
        # also scan the whole video, so quiet but exciting scenes are not missed
        print("Scanning for scenes...", flush=True)
        step = max(10.0, duration / 360)
        found = []
        times = [float(t) for t in np.arange(7.0, duration - 7, step)]
        tag = ",".join(sorted(wanted))
        progress("scenes", 0, len(times))

        def scan(t):
            return cached(path, f"scan-{tag}-{t:.1f}", lambda: list(look(classify, path, [t], wanted)))

        with concurrent.futures.ThreadPoolExecutor(3) as pool:
            for n, (t, (name, conf, unsafe)) in enumerate(zip(times, pool.map(scan, times)), 1):
                if name and unsafe < 0.3:
                    found.append((conf, t))
                if n % 20 == 0 or n == len(times):
                    progress("scenes", n, len(times))
        for conf, t in sorted(found, reverse=True)[:40]:
            if all(abs(t - c[1]) > 20 for c in cands):
                cands.append((0.4 * top, t))
        print(f"Checking {len(cands)} candidate moments...", flush=True)
    progress("moments", 0, len(cands))
    model = load_model()
    moments = []
    for n, (loud, peak) in enumerate(cands, 1):
        if model is None:
            words = []
        else:
            words = cached(path, f"words-{lang}-{peak:.2f}",
                           lambda: transcribe_window(model, path, max(0, peak - 6), 11, lang))
        m = build_moment(loud, peak, words, top)
        times = [m["start"] + m["dur"] * f for f in (0.25, 0.5, 0.75)]
        m["scene"], conf, unsafe = look(classify, path, times, wanted)
        if unsafe >= 0.3:
            continue                  # leave out nudity or sexual scenes
        m["score"] += 3.0 * conf
        if m["scene"] and conf >= 0.55:
            m["label"] = SCENES[m["scene"]][1]
        moments.append(m)
        progress("moments", n, len(cands))
    kept, used, pool = [], {}, list(moments)
    while pool:
        m = max(pool, key=lambda m: m["score"] - 0.7 * used.get(m["scene"], 0) * bool(m["scene"]))
        pool.remove(m)
        m["prints"] = [fingerprint(path, m["start"] + m["dur"] * f) for f in (0.2, 0.5, 0.8)]
        if not is_repeat(m, kept):
            kept.append(m)
            used[m["scene"]] = used.get(m["scene"], 0) + 1
        if len(kept) == need:
            break
    if not kept:
        sys.exit("No usable moments found.")
    kept.sort(key=lambda m: -m["score"])
    count = min(shorts, max(1, len(kept) // hooks))
    groups = [kept[i:len(kept):count][:hooks] for i in range(count)]
    # strongest first, second strongest last, the rest in story order
    return [[g[0]] + sorted(g[2:], key=lambda m: m["start"]) + g[1:2] for g in groups]

def find_cam(path, vw, vh, duration):
    """Face that keeps showing up in the same place = the streamer's cam."""
    try:
        import cv2
        det = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
        if det.empty():
            raise RuntimeError("no face model")
    except Exception:
        print("Face detection unavailable. Use --cam to set the box.")
        return None
    hits, samples = [], 16
    for i in range(samples):
        t = duration * (i + 0.5) / samples
        progress("facecam", i + 1, samples)
        try:
            raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{t:.2f}", "-i", path, "-frames:v", "1",
                                  "-f", "rawvideo", "-pix_fmt", "gray", "-"],
                                 check=True, capture_output=True, timeout=30).stdout
        except (subprocess.TimeoutExpired, subprocess.CalledProcessError) as error:
            print(f"Face cam sample {i + 1}/{samples} failed: {error}", flush=True)
            continue
        if len(raw) != vw * vh:
            continue
        img = np.frombuffer(raw, np.uint8).reshape(vh, vw)
        for (x, y, w, h) in det.detectMultiScale(img, 1.1, 6, minSize=(vh // 14, vh // 14)):
            hits.append((i, x + w / 2, y + h / 2, w))
    best = []
    for h in hits:
        group = {g[0]: g for g in hits
                 if abs(g[1] - h[1]) < vw * 0.04 and abs(g[2] - h[2]) < vh * 0.05}
        if len(group) > len(best):
            best = list(group.values())
    if len(best) < samples * 0.3:
        return None
    cx = sorted(g[1] for g in best)[len(best) // 2]
    cy = sorted(g[2] for g in best)[len(best) // 2]
    fw = sorted(g[3] for g in best)[len(best) // 2]
    bw = min(vw, fw * 2.8)
    bh = min(vh, bw * PANEL_H / W)
    x = min(max(0, cx - bw / 2), vw - bw)
    y = min(max(0, cy - bh / 2), vh - bh)
    return (x, y, bw, bh)

def group_words(words):
    groups = []
    for w in words:
        g = groups[-1] if groups else None
        if g and len(g) < 3 and w[0] - g[-1][1] < 0.5 and sum(len(x[2]) for x in g) + len(w[2]) <= 16:
            g.append(w)
        else:
            groups.append([w])
    return groups

@functools.lru_cache(maxsize=None)
def font(size):
    return ImageFont.truetype(FONT, size) if FONT else ImageFont.load_default(size)

@functools.lru_cache(maxsize=256)
def caption_sprite(words, active, style):
    color, hi, outline, box, tilt, _ = STYLES[style]
    size = 126
    while True:
        f = font(size)
        widths = [f.getlength(w) for w in words]
        gap = size * 0.28
        total = sum(widths) + gap * (len(words) - 1)
        if total <= W - 135 or size <= 54:
            break
        size -= 6
    img = Image.new("RGBA", (int(total) + 90, int(size * 1.7)), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    x, y = 45, img.height / 2
    for i, (w, wid) in enumerate(zip(words, widths)):
        on = i == active
        if on and box:
            d.rounded_rectangle([x - 16, y - size * 0.64, x + wid + 16, y + size * 0.64], 24, fill=box)
        d.text((x, y), w, font=f, anchor="lm", fill=hi if on else color,
               stroke_width=0 if on and box else max(4, size // 14), stroke_fill=outline)
        x += wid + gap
    return img.rotate(tilt, expand=True, resample=Image.BICUBIC)

@functools.lru_cache(maxsize=64)
def banner(text, style):
    size = 81
    while font(size).getlength(text) > W - 150 and size > 40:
        size -= 2
    f = font(size)
    img = Image.new("RGBA", (int(f.getlength(text)) + 76, 138), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    fill = STYLES[style][3] or STYLES[style][1]
    d.rounded_rectangle([0, 0, img.width - 1, 137], 30, fill=fill)
    dark = fill in ("#FF2E88", "#FF3B30")
    d.text((img.width / 2, 69), text, font=f, anchor="mm", fill="white" if dark else "black")
    return img

def paste(canvas, sprite, cx, cy, scale=1.0):
    if scale != 1.0:
        sprite = sprite.resize((max(1, int(sprite.width * scale)), max(1, int(sprite.height * scale))),
                               Image.BILINEAR)
    canvas.paste(sprite, (int(cx - sprite.width / 2), int(cy - sprite.height / 2)), sprite)

def crop_fill(frame, box, size, zoom=1.0, dx=0, dy=0):
    """Crop the centre of box to the target shape, zoomed, and resize."""
    x, y, bw, bh = box
    ratio = size[0] / size[1]
    cw, ch = (bh * ratio, bh) if bw / bh > ratio else (bw, bw / ratio)
    cw, ch = cw / zoom, ch / zoom
    cx = min(max(x + bw / 2 + dx, cw / 2), frame.width - cw / 2)
    cy = min(max(y + bh / 2 + dy, ch / 2), frame.height - ch / 2)
    return frame.resize(size, Image.LANCZOS, box=(max(0, cx - cw / 2), max(0, cy - ch / 2),
                                                  min(frame.width, cx + cw / 2),
                                                  min(frame.height, cy + ch / 2)))

def card(img, angle=0, circle=False, border="white"):
    """Cam as a moving sticker: bordered, optionally round and tilted."""
    mask = Image.new("L", img.size, 0)
    d = ImageDraw.Draw(mask)
    box = [0, 0, img.width - 1, img.height - 1]
    (d.ellipse(box, fill=255) if circle else d.rounded_rectangle(box, 39, fill=255))
    out = img.convert("RGBA")
    d2 = ImageDraw.Draw(out)
    if circle:
        d2.ellipse(box, outline=border, width=15)
    else:
        d2.rounded_rectangle(box, 39, outline=border, width=15)
    out.putalpha(mask)
    return out.rotate(angle, expand=True, resample=Image.BICUBIC) if angle else out

def framed(frame, zoom, dx, dy):
    """Gameplay at 4:5 over a blurred copy: less enlargement, so less blur."""
    full = (0, 0, frame.width, frame.height)
    bg = crop_fill(frame, full, (90, 160)).filter(ImageFilter.GaussianBlur(3)).resize((W, H))
    bg.paste(crop_fill(frame, full, (W, 1350), zoom, dx, dy), (0, (H - 1350) // 2))
    return bg

def compose(frame, t, m, k, total, cam, groups, label, fmt):
    style = k % len(STYLES)
    accent = STYLES[style][1]
    full = (0, 0, frame.width, frame.height)
    since = t - m["peak"]
    punch = 0.10 * max(0, 1 - t / 0.25) + (0.12 * max(0, 1 - since / 0.9) if since >= 0 else 0)
    zoom = 1.0 + 0.04 * t / m["dur"] + punch
    shake = 0 <= since < 0.35
    dx = random.uniform(-6, 6) if shake else 0
    dy = random.uniform(-6, 6) if shake else 0
    layout = fmt
    if fmt == "dynamic":
        layout = ("split_top", "bubble", "split_bottom", "card", "twin")[k % 5]
    banner_y, caption_y = 225, H * 0.70
    if not cam:
        canvas = framed(frame, zoom + (0.08 if k % 2 and since >= 0 else 0),
                        dx + (25 * math.sin(t * 1.3) if k % 2 else 0), dy)
    elif fmt == "dynamic" and 0.25 <= since < 0.9 and k % 2 == 0 and cam[2] >= 200:
        canvas = crop_fill(frame, cam, (W, H), 1.0 + 0.15 * since, dx, dy)   # full-screen reaction
    elif layout in ("split_top", "split_bottom"):
        top = layout == "split_top"
        canvas = Image.new("RGB", (W, H), accent)
        canvas.paste(crop_fill(frame, full, (W, H - PANEL_H), zoom, dx, dy), (0, PANEL_H if top else 0))
        face = crop_fill(frame, cam, (W, PANEL_H), 1.06 + punch + 0.05 * abs(math.sin(t * 5)))
        slide = int((-W if top else W) * max(0, 1 - t / 0.3) ** 2 + 21 * math.sin(t * 7))
        canvas.paste(face, (slide, 0 if top else H - PANEL_H))
        banner_y = PANEL_H + 105 if top else 150
        caption_y = H * 0.70 if top else H * 0.55
    elif layout == "bubble":
        canvas = framed(frame, zoom, dx, dy)
        face = card(crop_fill(frame, cam, (495, 495), 1.1 + punch), circle=True, border=accent)
        paste(canvas, face, W / 2 + 255 * math.sin(t * 2.6), 495 + 150 * abs(math.sin(t * 4.2)),
              1.0 + (0.3 if 0 <= since < 0.8 else 0))
        banner_y = 135
    elif layout == "card":
        canvas = framed(frame, zoom, dx, dy)
        face = card(crop_fill(frame, cam, (690, 450), 1.05 + punch), 9 * math.sin(t * 4), border=accent)
        paste(canvas, face, W / 2 + 150 * math.sin(t * 2), 460, 1.0 + (0.22 if 0 <= since < 0.8 else 0))
        banner_y = 135
    else:                             # twin cams, one mirrored
        canvas = Image.new("RGB", (W, H), accent)
        canvas.paste(crop_fill(frame, full, (W, H - PANEL_H), zoom, dx, dy), (0, PANEL_H))
        face = crop_fill(frame, cam, (W // 2 - 6, PANEL_H), 1.15 + punch)
        jump = int(39 * abs(math.sin(t * 6)))
        canvas.paste(face, (0, -jump))
        canvas.paste(ImageOps.mirror(face), (W // 2 + 6, jump - 39))
        banner_y = PANEL_H + 105

    if t < 1.7:
        paste(canvas, banner(label, style), W / 2, banner_y, min(1.0, 0.6 + t * 3))

    for g in groups:
        if g[0][0] <= t < g[-1][1] + 0.25:
            active = max((i for i, w in enumerate(g) if w[0] <= t), default=0)
            age = t - g[0][0]
            motion = STYLES[style][5]
            scale, ox, oy = 1.0, 0, 0
            if motion == "pop":
                scale = 0.7 + 0.3 * min(1, age / 0.12) + 0.08 * max(0, 1 - (t - g[active][0]) / 0.15)
            elif motion == "slide":
                ox = -W * max(0, 1 - age / 0.15)
            elif motion == "bounce":
                oy = -60 * abs(math.sin(age * 14)) * max(0, 1 - age / 0.45)
            else:
                ox = 9 * math.sin(age * 55) * max(0, 1 - age / 0.35)
            paste(canvas, caption_sprite(tuple(w[2] for w in g), active, style),
                  W / 2 + ox, caption_y + oy, scale)
            break

    if t < 0.1:
        canvas = Image.blend(canvas, Image.new("RGB", (W, H), "white"), 0.7 * (1 - t / 0.1))
    ImageDraw.Draw(canvas).rectangle([0, 0, int(W * (k + t / m["dur"]) / total), 15], fill=accent)
    return canvas

def make_previews(path, vw, vh, duration, cam, folder, at):
    """One still per format, drawn by the same code as the final video."""
    os.makedirs(folder, exist_ok=True)
    t = at if at is not None else duration * 0.4
    raw = run(["ffmpeg", "-v", "error", "-ss", f"{t:.2f}", "-i", path, "-frames:v", "1",
               "-vf", f"scale={vw}:{vh},unsharp=5:5:0.7", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
    if len(raw) != vw * vh * 3:
        sys.exit("Could not read a preview frame.")
    frame = Image.frombytes("RGB", (vw, vh), raw)
    frame.save(os.path.join(folder, "source.jpg"), quality=90)
    m = {"dur": 4.0, "peak": 3.0}
    words = group_words([(0.0, 3.0, "YOUR"), (0.0, 3.0, "CAPTIONS"), (0.0, 3.0, "HERE")])
    files = {}
    preview_formats = [fmt for fmt in FORMATS if fmt != "gameplay"] if cam else ["gameplay"]
    for index, fmt in enumerate(preview_formats, 1):
        progress("preview", index - 1, len(preview_formats))
        files[fmt] = os.path.join(folder, f"{fmt}.jpg")
        compose(frame, 1.0, m, 0, 1, cam, words, "HOOK TEXT HERE", fmt).save(files[fmt], quality=90)
    box = [round(cam[0] / vw, 4), round(cam[1] / vh, 4), round(cam[2] / vw, 4),
           round(cam[3] / vh, 4)] if cam else None
    info = {"cam": box, "source": [vw, vh], "formats": {f: FORMATS.get(f, "Gameplay only") for f in files},
            "files": files}
    with open(os.path.join(folder, "preview.json"), "w") as fh:
        json.dump(info, fh, indent=2)
    print("PREVIEW " + json.dumps(info), flush=True)
    progress("preview", len(preview_formats), len(preview_formats))

def render_hook(job):
    path, vw, vh, m, k, total, cam, label, fmt, out = job
    size = vw * vh * 3
    frames = round(m["dur"] * FPS)
    enc = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24",
                            "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-", "-c:v", "libx264",
                            "-preset", "faster", "-crf", "18", "-pix_fmt", "yuv420p", out],
                           stdin=subprocess.PIPE)
    dec = subprocess.Popen(["ffmpeg", "-v", "error", "-ss", f"{m['start']:.3f}", "-i", path,
                            "-vf", f"fps={FPS},scale={vw}:{vh}:flags=lanczos,"
                                   "unsharp=5:5:0.7,eq=saturation=1.2:contrast=1.05",
                            "-frames:v", str(frames), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                           stdout=subprocess.PIPE)
    groups = group_words(m["words"])
    last = None
    for n in range(frames):
        raw = dec.stdout.read(size)
        if len(raw) == size:
            last = raw
        if last is None:
            raise RuntimeError("Could not read video frames.")
        frame = Image.frombytes("RGB", (vw, vh), last)
        enc.stdin.write(compose(frame, n / FPS, m, k, total, cam, groups, label, fmt).tobytes())
    dec.stdout.close()
    dec.wait()
    enc.stdin.close()
    if enc.wait():
        raise RuntimeError("Video encoding failed.")
    return out

def render_video(path, vw, vh, moments, cam, labels, silent, fmt):
    folder = os.path.dirname(silent)
    jobs = [(path, vw, vh, m, k, len(moments), cam,
             labels[k % len(labels)] if labels else (m["label"] or LABELS[k % len(LABELS)]),
             fmt, os.path.join(folder, f"hook{k}.mp4")) for k, m in enumerate(moments)]
    with concurrent.futures.ProcessPoolExecutor(WORKERS) as pool:
        for n, _ in enumerate(pool.map(render_hook, jobs), 1):
            progress("render", n, len(jobs))
    listing = os.path.join(folder, "hooks.txt")
    with open(listing, "w") as fh:
        fh.writelines(f"file '{os.path.basename(j[-1])}'\n" for j in jobs)
    run(["ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", listing, "-c", "copy", silent])

def make_sfx(moments, wav):
    """Our own sounds: a whoosh on every cut and a low boom on every peak."""
    rate = 48000
    out = np.zeros(int(rate * sum(m["dur"] for m in moments)) + rate, np.float32)
    rng = np.random.default_rng(1)
    def add(at, sound):
        i = int(at * rate)
        out[i:i + len(sound)] += sound[:len(out) - i]
    n = int(rate * 0.22)
    whoosh = np.convolve(rng.standard_normal(n), np.ones(12) / 12, "same") * np.sin(np.linspace(0, np.pi, n)) ** 2
    t = np.arange(int(rate * 0.5)) / rate
    boom = np.sin(2 * np.pi * (70 * t - 35 * t * t)) * np.exp(-7 * t)
    start = 0.0
    for m in moments:
        add(max(0, start - 0.08), (0.35 * whoosh).astype(np.float32))
        add(start + m["peak"], (0.4 * boom).astype(np.float32))
        start += m["dur"]
    with wave.open(wav, "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(rate)
        f.writeframes((np.clip(out, -1, 1) * 32767).astype(np.int16).tobytes())

def add_audio(path, moments, silent, out, sfx):
    cmd = ["ffmpeg", "-v", "error", "-y", "-i", silent]
    for m in moments:
        cmd += ["-ss", f"{m['start']:.3f}", "-t", f"{m['dur']:.3f}", "-i", path]
    count = len(moments)
    graph = "".join(
        f"[{i}:a]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,apad,"
        f"atrim=0:{m['dur']:.3f},afade=t=in:d=0.03,afade=t=out:st={m['dur'] - 0.05:.3f}:d=0.05[a{i}];"
        for i, m in enumerate(moments, 1))
    graph += "".join(f"[a{i}]" for i in range(1, count + 1)) + f"concat=n={count}:v=0:a=1[game];"
    if sfx:
        wav = silent + ".wav"
        make_sfx(moments, wav)
        cmd += ["-i", wav]
        graph += (f"[{count + 1}:a]aformat=channel_layouts=stereo[fx];"
                  "[game][fx]amix=inputs=2:duration=first:normalize=0[mix];[mix]")
    else:
        graph += "[game]"
    graph += "loudnorm=I=-14:TP=-1.5[a]"
    run(cmd + ["-filter_complex", graph, "-map", "0:v", "-map", "[a]", "-c:v", "copy",
               "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", out])

def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("video")
    ap.add_argument("--shorts", type=int, default=1, choices=range(1, MAX_SHORTS + 1), metavar="1-3")
    ap.add_argument("--start", help="use the video from this time, e.g. 0:00:00")
    ap.add_argument("--end", help="use the video up to this time, e.g. 1:00:00")
    ap.add_argument("--cam")
    ap.add_argument("--format", default="split_top", choices=list(FORMATS))
    ap.add_argument("--preview", metavar="FOLDER", help="only draw the format previews, then stop")
    ap.add_argument("--at", type=float, help="second of the video to use for the preview")
    ap.add_argument("--no-sfx", action="store_true")
    ap.add_argument("--nocam", action="store_true")
    ap.add_argument("--lang", help="speech language code, e.g. en or hi (default: detect)")
    ap.add_argument("--scenes", default=",".join(SCENES),
                    help="scene types to look for, or 'off'. Choices: " + ", ".join(SCENES))
    ap.add_argument("--labels", help="your own hook texts, separated by |")
    ap.add_argument("--out", help="output folder (default: next to the video)")
    args = ap.parse_args()
    path = os.path.abspath(os.path.expanduser(args.video))
    if not os.path.isfile(path):
        sys.exit(f"File not found: {path}")
    wanted = set() if args.scenes == "off" else {x.strip() for x in args.scenes.split(",")}
    if wanted - set(SCENES):
        sys.exit("Unknown scene type: " + ", ".join(sorted(wanted - set(SCENES))))
    began = time.time()
    vw, vh, duration = probe(path)
    if duration > MAX_DURATION_SECONDS:
        sys.exit(f"Video is longer than {MAX_HOURS} hours. Please upload a shorter one.")
    if vh < 1080:
        print(f"Note: source is only {vh}p. A 1080p source will look much sharper.")
    start = seconds(args.start) if args.start else 0.0
    end = min(seconds(args.end), duration) if args.end else duration
    try:
        validate_range(start, end, duration)
    except ValueError as error:
        sys.exit(str(error))
    print(f"Using {clock(start)} to {clock(end)}", flush=True)
    path_in = path
    path = prepare(path, start, end, duration)
    vw, vh, duration = probe(path)
    if args.at is not None and not 0 <= args.at < duration:
        sys.exit(f"--at must be inside the selected clip (0 to {duration:.0f} seconds).")
    cam = None
    if args.cam:
        x, y, w, h = (float(v) for v in args.cam.split(","))
        if not (0 <= x < 1 and 0 <= y < 1 and 0 < w <= 1 - x + 1e-3 and 0 < h <= 1 - y + 1e-3):
            sys.exit("--cam values must be fractions that stay inside the frame.")
        cam = (x * vw, y * vh, w * vw, h * vh)
    elif not args.nocam:
        print("Looking for the face cam...", flush=True)
        cam = find_cam(path, vw, vh, duration)
    print("Face cam found." if cam else "No face cam: gameplay only.", flush=True)
    if args.preview:
        make_previews(path, vw, vh, duration, cam, os.path.abspath(args.preview), args.at)
        return
    folder = os.path.abspath(os.path.expanduser(args.out)) if args.out else os.path.dirname(path_in)
    os.makedirs(folder, exist_ok=True)
    print("Finding the best moments...", flush=True)
    plan = select_moments(path, duration, args.shorts, HOOKS, args.lang, wanted)
    for n, p in enumerate(plan, 1):
        if len(p) < HOOKS:
            print(f"Short {n}: only {len(p)} non-repeating moments found.")
    if len(plan) < args.shorts:
        print(f"Only enough material for {len(plan)} Short(s).")
    labels = args.labels.upper().split("|") if args.labels else None
    stamp = time.strftime("%Y%m%d-%H%M%S")
    for s, moments in enumerate(plan, 1):
        out = os.path.join(folder, f"short_{stamp}_{s}.mp4")
        times = ", ".join(clock(start + m["start"]) for m in moments)
        print(f"Short {s}/{len(plan)} from {times}", flush=True)
        with tempfile.TemporaryDirectory() as tmp:
            silent = os.path.join(tmp, "silent.mp4")
            render_video(path, vw, vh, moments, cam, labels, silent, args.format)
            progress("finalize", 0, 1)
            add_audio(path, moments, silent, out, not args.no_sfx)
            progress("finalize", 1, 1)
        print("  scenes: " + ", ".join(m["scene"] or "reaction" for m in moments))
        print(f"SAVED {out}", flush=True)
    print(f"Done in {time.time() - began:.0f} seconds")
    progress("complete", 1, 1)

if __name__ == "__main__":
    main()
