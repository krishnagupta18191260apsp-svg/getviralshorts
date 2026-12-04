#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

echo "=== Shorts Studio Setup (Mac / Linux) ==="
echo "Working directory: $SCRIPT_DIR"

MISSING=()

# 1. Check Node.js and npm
if ! command -v node >/dev/null 2>&1; then
  MISSING+=("Node.js (v18+): Install on macOS with 'brew install node' or download from https://nodejs.org/")
else
  NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
  if [ "$NODE_MAJOR" -lt 18 ]; then
    MISSING+=("Node.js v18+ (found v$(node -v)): Upgrade Node.js from https://nodejs.org/ or 'brew upgrade node'")
  fi
fi

if ! command -v npm >/dev/null 2>&1; then
  MISSING+=("npm: Usually installed with Node.js (https://nodejs.org/)")
fi

# 2. Check Python 3.10+ (tested on Python 3.12)
PYTHON_BIN=""
PYTHON_TOO_OLD=""
for candidate in python3.12 python3.11 python3.10 python3 python3.13 python3.14; do
  if command -v "$candidate" >/dev/null 2>&1; then
    if "$candidate" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >/dev/null 2>&1; then
      PYTHON_BIN="$(command -v "$candidate")"
      break
    elif [ -z "$PYTHON_TOO_OLD" ]; then
      PYTHON_TOO_OLD="$("$candidate" --version 2>&1 || echo "$candidate (< 3.10)")"
    fi
  fi
done

if [ -z "$PYTHON_BIN" ]; then
  if [ -n "$PYTHON_TOO_OLD" ]; then
    MISSING+=("Python 3.10–3.12 (found $PYTHON_TOO_OLD, which is older than 3.10 and unsupported): Install Python 3.12 on macOS with 'brew install python@3.12' or download from https://www.python.org/downloads/ (Ubuntu/Debian: 'sudo apt install python3 python3-venv python3-pip')")
  else
    MISSING+=("Python 3.10–3.12 (tested on 3.12): Install on macOS with 'brew install python@3.12' or download from https://www.python.org/downloads/ (Ubuntu/Debian: 'sudo apt install python3 python3-venv python3-pip')")
  fi
fi

# 3. Check FFmpeg and FFprobe
if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
  MISSING+=("ffmpeg & ffprobe: Install on macOS with 'brew install ffmpeg' (Ubuntu/Debian: 'sudo apt install ffmpeg')")
fi

if [ ${#MISSING[@]} -gt 0 ]; then
  echo ""
  echo "ERROR: Missing or unsupported required software:"
  for item in "${MISSING[@]}"; do
    echo "  - $item"
  done
  echo ""
  echo "Please install the missing item(s) above, then re-run ./setup.sh."
  exit 1
fi

echo "[1/5] Prerequisites verified:"
echo "  - Node.js: $(node -v)"
echo "  - Python:  $("$PYTHON_BIN" --version) ($PYTHON_BIN)"
echo "  - FFmpeg:  $(ffmpeg -version | head -n 1)"

if "$PYTHON_BIN" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 13) else 1)" >/dev/null 2>&1; then
  echo ""
  echo "WARNING: $("$PYTHON_BIN" --version) is newer than Python 3.12."
  echo "         Shorts Studio was tested on Python 3.12; Python 3.13+ is untested and AI dependencies (such as PyTorch or onnxruntime) may fail to install."
  echo "         If setup fails, install Python 3.12 and re-run ./setup.sh."
  echo ""
fi

echo "[2/5] Creating Python virtual environment (.venv)..."
if [ ! -x "$SCRIPT_DIR/.venv/bin/python" ]; then
  "$PYTHON_BIN" -m venv "$SCRIPT_DIR/.venv"
fi

echo "[3/5] Installing Python dependencies and upgrading certifi..."
"$SCRIPT_DIR/.venv/bin/python" -m pip install --upgrade pip certifi
"$SCRIPT_DIR/.venv/bin/pip" install -r "$SCRIPT_DIR/requirements.txt"

echo "[4/5] Installing Node.js dependencies..."
npm install

echo "[5/5] Downloading AI models (Whisper + CLIP) so your first Short starts quickly..."
CERT_FILE="$("$SCRIPT_DIR/.venv/bin/python" -c "import certifi; print(certifi.where())")"
if [ -z "${SSL_CERT_FILE:-}" ] && [ -f "$CERT_FILE" ]; then
  export SSL_CERT_FILE="$CERT_FILE"
fi

"$SCRIPT_DIR/.venv/bin/python" - <<'PY'
import sys

print("  -> [1/2] Downloading Faster-Whisper 'small' speech model...", flush=True)
try:
    from faster_whisper import WhisperModel
    WhisperModel("small", device="cpu", compute_type="int8")
    print("     Whisper 'small' ready.", flush=True)
except Exception as exc:
    print(f"ERROR downloading Whisper model: {exc}", file=sys.stderr, flush=True)
    print("If you see CERTIFICATE_VERIFY_FAILED, keep TLS verification enabled and verify certifi / macOS Install Certificates.command / SSL_CERT_FILE.", file=sys.stderr, flush=True)
    sys.exit(1)

print("  -> [2/2] Downloading CLIP scene model (openai/clip-vit-base-patch32)...", flush=True)
try:
    from transformers import CLIPModel, CLIPProcessor
    name = "openai/clip-vit-base-patch32"
    CLIPModel.from_pretrained(name)
    CLIPProcessor.from_pretrained(name)
    print("     CLIP model ready.", flush=True)
except Exception as exc:
    print(f"ERROR downloading CLIP model: {exc}", file=sys.stderr, flush=True)
    print("If you see CERTIFICATE_VERIFY_FAILED, keep TLS verification enabled and verify certifi / macOS Install Certificates.command / SSL_CERT_FILE.", file=sys.stderr, flush=True)
    sys.exit(1)
PY

echo ""
echo "Setup complete! To start Shorts Studio, run:"
echo "  ./start.sh"
