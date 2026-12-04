#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

if [ ! -x "$SCRIPT_DIR/.venv/bin/python" ] || [ ! -d "$SCRIPT_DIR/node_modules" ]; then
  echo "ERROR: Shorts Studio is not set up yet. Run ./setup.sh first."
  exit 1
fi

if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
  echo "ERROR: ffmpeg and ffprobe must be installed and on your PATH."
  exit 1
fi

echo "Starting Shorts Studio (localhost only)..."
echo "Open in your browser once ready: http://127.0.0.1:5173/"
echo "Press Ctrl+C to stop."
exec npm run dev
