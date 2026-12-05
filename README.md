# Shorts Studio

Shorts Studio turns long gameplay or creator videos (up to 3 hours) into vertical 9:16 YouTube Shorts on your own computer using native FFmpeg, face-cam layouts, and word-level speech captions. An optional Story Mode groups connected moments into a single narrative clip sequence with custom AI-written hooks.

![Shorts Studio upload and layout preview](docs/screenshot-preview.png)

![Shorts Studio generated Short player](docs/screenshot-output.png)


---

## Quick Install (one command)

**Mac or Ubuntu/Debian Linux** (open Terminal and paste):

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/krishnagupta18191260apsp-svg/getviralshorts/main/install.sh)"
```

**Windows 10/11** (open PowerShell and paste; this installer is untested):

```powershell
irm https://raw.githubusercontent.com/krishnagupta18191260apsp-svg/getviralshorts/main/install.ps1 | iex
```

This installs Git, Node.js, Python 3.12 and ffmpeg if missing, downloads the project, runs setup and starts the app. The first run downloads several GB of AI models and can take 10 to 30+ minutes. It prints a localhost link; open it in your browser. To start it again later: `cd ~/getviralshorts && ./start.sh` (Windows: `cd $HOME\getviralshorts; .\start.bat`). Prefer to do it step by step? Use the manual instructions below.

## System Requirements

- **Computer:** A reasonably recent Mac, Windows, or Linux computer (multi-core CPU recommended)
- **Disk space:** About **10 GB free** (for Python packages, speech/vision AI models, and temporary video processing cache)
- **Internet connection & first-run time:** Required during first-time setup and when using **Story Mode**. Setup downloads **several GB of Python packages and AI models** on the first run and can take **10 to 30+ minutes** on a slow connection.

> **Tested environment:** Tested only on **macOS** with **Python 3.12**, **Node 24**, and **ffmpeg 9**. **Other versions, Windows, and Linux are untested.**

---

## Setup & Usage

1. **Install prerequisites**
   - **Node.js (v18 or newer):** [https://nodejs.org/](https://nodejs.org/) (macOS Homebrew: `brew install node`)
   - **Python (3.10–3.12 recommended; tested on 3.12):** [https://www.python.org/downloads/](https://www.python.org/downloads/) (macOS Homebrew: `brew install python@3.12`)
   - **FFmpeg & FFprobe:** [https://ffmpeg.org/download.html](https://ffmpeg.org/download.html) (macOS Homebrew: `brew install ffmpeg`)

2. **Download this project**
   - Using Git:
     ```bash
     git clone https://github.com/krishnagupta18191260apsp-svg/getviralshorts.git
     cd getviralshorts
     ```
   - Or click **Code -> Download ZIP** on GitHub, unzip it, and `cd` into the unzipped folder in Terminal / Command Prompt.

3. **Run the setup script**
   - **Mac / Linux:**
     ```bash
     chmod +x setup.sh start.sh
     ./setup.sh
     ```
   - **Windows (Command Prompt):**
     ```bat
     setup.bat
     ```
   This verifies Node.js, Python 3.10+, and `ffmpeg`/`ffprobe`, creates a local `.venv` Python environment, installs dependencies (`certifi` included), runs `npm install`, and downloads the speech (`faster-whisper`) and scene (`CLIP`) models. First-time setup downloads several GB of AI models and packages, so allow **10 to 30+ minutes** on a slower connection.

4. **Start the app**
   - **Mac / Linux:**
     ```bash
     ./start.sh
     ```
   - **Windows:**
     ```bat
     start.bat
     ```

5. **Open the localhost link**
   - Open the printed URL in your browser (default: `http://127.0.0.1:5173/`). The server binds to `127.0.0.1` (localhost) only.

---

## Optional: Story Mode API Key (Groq or OpenRouter)

Story Mode uses an LLM to choose connected story clips and write short hooks. Standard mode works offline after initial setup without any API key.

1. Get a free API key from either:
   - **Groq:** [https://console.groq.com/keys](https://console.groq.com/keys)
   - **OpenRouter:** [https://openrouter.ai/keys](https://openrouter.ai/keys)
2. Either:
   - Paste your key directly into the **Story Mode & Enhancements -> AI Provider Key** field in the web app (held in memory only and passed via environment variables to Python), **or**
   - Export `GROQ_API_KEY` or `OPENROUTER_API_KEY` in your terminal before running `./start.sh` / `start.bat` (see `.env.example` for variable names — never commit real keys or `.env` files).

**Privacy notice:** Your video files **always stay on your computer** and are processed locally with FFmpeg. When **Story Mode** is enabled, **only speech transcript text** is sent online to Groq or OpenRouter.

---

## What to Expect

- **Processing time:** Creating a Short typically takes **a few minutes up to ~15 minutes** depending on your CPU speed, the length of the selected time range, and whether Story Mode is enabled.
- **Video quality:** Results depend heavily on your source footage (clear speech and expressive gameplay/audio spikes work best). A **720p or 1080p** source video looks best.
- **No guarantees:** This tool does not promise views, virality, engagement, or specific editing quality.

---

## Troubleshooting

- **`ffmpeg` or `ffprobe` not found**
  - Install FFmpeg (`brew install ffmpeg` on macOS, `sudo apt install ffmpeg` on Ubuntu/Debian, or `winget install Gyan.FFmpeg` on Windows), then open a new terminal and confirm `ffmpeg -version` and `ffprobe -version` both work.
- **`CERTIFICATE_VERIFY_FAILED` (TLS / SSL certificate error)**
  - Keep certificate verification enabled (**never** disable TLS verification or use unverified contexts).
  - Run `./.venv/bin/pip install --upgrade certifi` (or `.venv\Scripts\pip.exe install --upgrade certifi` on Windows).
  - If you installed Python from `python.org` on macOS, run `/Applications/Python 3.x/Install Certificates.command`.
  - If you are on a corporate or school network that inspects HTTPS traffic, ask your IT team for their root CA certificate `.pem` file and export `SSL_CERT_FILE=/path/to/ca.pem` before running setup/start.
- **Port `5173` is already in use**
  - Close any older Shorts Studio terminal window, or open the alternate localhost port printed by Vite (for example `http://127.0.0.1:5174/`).
- **Out of disk space**
  - Video transcoding and model caches require temporary disk space (~10 GB free recommended). Delete unused session folders inside `temp/shorts-studio/` or clear old caches in `~/.cache/shorts_studio`.
- **Video won't decode**
  - If an input video uses an unusual codec or corrupted container, convert it to standard H.264 MP4 first:
    ```bash
    ffmpeg -i input_video.mkv -c:v libx264 -preset veryfast -crf 18 -c:a aac -b:a 192k output_h264.mp4
    ```
- **Setup was interrupted**
  - Re-running `./setup.sh` (or `setup.bat`) is safe and will resume installing missing packages and models.

---

## Content & Legal Notice

Only process and publish footage that you own or have explicit permission to use. You are solely responsible for the content you upload, edit, and publish.

---

## License

Released under the [MIT License](LICENSE).
