#!/usr/bin/env bash
# One-command installer for Shorts Studio: macOS, and Ubuntu/Debian Linux.
# Installs Git, Node.js, Python 3.12 and ffmpeg if missing, downloads the project,
# runs setup, then starts the app and prints the localhost link.
# Run it again any time: it updates the project and starts it.
set -euo pipefail

REPO_URL="https://github.com/krishnagupta18191260apsp-svg/getviralshorts.git"
DIR="${GVS_DIR:-$HOME/getviralshorts}"
DRY="${GVS_DRY_RUN:-}"             # set to 1 to print the steps without doing them
OS="${GVS_OS:-$(uname -s)}"

say()  { printf '\n==> %s\n' "$*"; }
die()  { printf '\nERROR: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
run()  { if [ -n "$DRY" ]; then printf '[dry-run] %s\n' "$*"; else "$@"; fi; }

node_ok() {
  have node || return 1
  [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 18 ]
}

install_homebrew() {
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
}

install_node_linux() {
  curl -fsSL https://deb.nodesource.com/setup_24.x | ${SUDO:+$SUDO -E} bash -
}

if [ "$OS" = "Darwin" ]; then
  say "Checking tools (macOS)"
  if ! have brew; then
    say "Installing Homebrew. It will ask for your Mac password; nothing shows while you type."
    run install_homebrew
  fi
  for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do
    if [ -x "$b" ]; then eval "$("$b" shellenv)"; break; fi
  done
  say "Installing Git, Python 3.12 and ffmpeg"
  run brew install git python@3.12 ffmpeg
  if ! node_ok; then
    say "Installing Node.js"
    run brew install node@24 || run brew install node
  fi
  if have brew; then
    NODE_BIN="$(brew --prefix node@24 2>/dev/null || true)/bin"
    [ -x "$NODE_BIN/node" ] && export PATH="$NODE_BIN:$PATH"
    PY_BIN="$(brew --prefix python@3.12 2>/dev/null || true)/bin"
  fi
elif [ "$OS" = "Linux" ]; then
  have apt-get || die "Automatic install supports Ubuntu and Debian. On other systems install Git, Node.js 18+, Python 3.10-3.12 and ffmpeg (with libx264), then run: git clone $REPO_URL && cd getviralshorts && ./setup.sh && ./start.sh"
  SUDO=""
  if [ "$(id -u)" -ne 0 ]; then have sudo || die "sudo is needed. Run this as root or install sudo."; SUDO="sudo"; fi
  say "Installing Git, Python, ffmpeg (asks for your password)"
  run $SUDO apt-get update
  run $SUDO apt-get install -y git curl ca-certificates ffmpeg python3 python3-venv python3-pip
  if ! node_ok; then
    say "Installing Node.js"
    run install_node_linux
    run $SUDO apt-get install -y nodejs
  fi
else
  die "Unsupported system: $OS. On Windows use install.ps1 instead."
fi

# Make "python3" point at Python 3.10-3.12 (the tested range) while setup runs.
SHIM="$(mktemp -d)"
trap 'rm -rf "$SHIM"' EXIT
PY=""
for v in python3.12 python3.11 python3.10; do
  if have "$v"; then PY="$(command -v "$v")"; break; fi
  if [ -n "${PY_BIN:-}" ] && [ -x "$PY_BIN/$v" ]; then PY="$PY_BIN/$v"; break; fi
done
if [ -n "$PY" ]; then ln -s "$PY" "$SHIM/python3"; export PATH="$SHIM:$PATH"; fi

say "Getting Shorts Studio into $DIR"
if [ -d "$DIR/.git" ]; then
  run git -C "$DIR" pull --ff-only || echo "Could not update; using the copy you already have."
elif [ -e "$DIR" ]; then
  die "$DIR already exists and is not this project. Move it, or set GVS_DIR to another folder."
else
  run git clone "$REPO_URL" "$DIR"
fi

if [ -z "$DRY" ]; then cd "$DIR"; fi
say "Setting up. This downloads several GB of AI models and can take 10 to 30+ minutes."
run bash setup.sh
say "Starting. Open the localhost link printed below in your browser. Press Ctrl+C to stop."
echo "Next time, just run:  cd \"$DIR\" && ./start.sh"
run bash start.sh
