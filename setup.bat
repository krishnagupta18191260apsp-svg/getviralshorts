@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo === Shorts Studio Setup (Windows) ===
echo Working directory: %CD%

set "MISSING=0"

where node >nul 2>&1
if errorlevel 1 (
  echo [MISSING] Node.js v18+ not found. Install via: winget install OpenJS.NodeJS.LTS  or https://nodejs.org/
  set "MISSING=1"
)

where npm >nul 2>&1
if errorlevel 1 (
  echo [MISSING] npm not found. Install Node.js from https://nodejs.org/
  set "MISSING=1"
)

set "PY_CMD="
set "PY_TOO_OLD=0"
where py >nul 2>&1
if not errorlevel 1 (
  for %%V in (3.12 3.11 3.10 3) do (
    if not defined PY_CMD (
      py -%%V -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>&1
      if not errorlevel 1 set "PY_CMD=py -%%V"
    )
  )
  if not defined PY_CMD (
    py -3 -c "import sys; raise SystemExit(0 if sys.version_info < (3, 10) else 1)" >nul 2>&1
    if not errorlevel 1 set "PY_TOO_OLD=1"
  )
)
if not defined PY_CMD (
  where python >nul 2>&1
  if not errorlevel 1 (
    python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>&1
    if not errorlevel 1 (
      set "PY_CMD=python"
    ) else (
      set "PY_TOO_OLD=1"
    )
  )
)
if not defined PY_CMD (
  if "%PY_TOO_OLD%"=="1" (
    echo [WARNING/UNSUPPORTED] Installed Python is older than 3.10. Shorts Studio requires Python 3.10+ ^(tested on 3.12^). Install via: winget install Python.Python.3.12  or https://www.python.org/downloads/
  ) else (
    echo [MISSING] Python 3.10+ not found. Install via: winget install Python.Python.3.12  or https://www.python.org/downloads/
  )
  set "MISSING=1"
)

where ffmpeg >nul 2>&1
if errorlevel 1 (
  echo [MISSING] ffmpeg not found. Install via: winget install Gyan.FFmpeg  or https://ffmpeg.org/download.html
  set "MISSING=1"
)

where ffprobe >nul 2>&1
if errorlevel 1 (
  echo [MISSING] ffprobe not found. Install FFmpeg via: winget install Gyan.FFmpeg  or https://ffmpeg.org/download.html
  set "MISSING=1"
)

if "%MISSING%"=="1" (
  echo.
  echo Please install the missing prerequisites above, restart Command Prompt, and re-run setup.bat.
  exit /b 1
)

echo [1/5] Prerequisites verified.
%PY_CMD% -c "import sys; sys.exit(0 if sys.version_info < (3, 13) else 1)" >nul 2>&1
if errorlevel 1 (
  echo.
  echo WARNING: Your selected Python is newer than Python 3.12.
  echo          Shorts Studio was tested on Python 3.12; Python 3.13+ is untested and AI dependencies ^(such as PyTorch or onnxruntime^) may fail to install.
  echo          If setup fails, install Python 3.12 and re-run setup.bat.
  echo.
)

echo [2/5] Creating Python virtual environment (.venv)...
if not exist ".venv\Scripts\python.exe" (
  %PY_CMD% -m venv ".venv"
  if errorlevel 1 exit /b 1
)

echo [3/5] Installing Python dependencies and upgrading certifi...
".venv\Scripts\python.exe" -m pip install --upgrade pip certifi
if errorlevel 1 exit /b 1
".venv\Scripts\pip.exe" install -r requirements.txt
if errorlevel 1 exit /b 1

echo [4/5] Installing Node.js dependencies...
call npm install
if errorlevel 1 exit /b 1

echo [5/5] Downloading AI models (Whisper + CLIP) so your first Short starts quickly...
for /f "delims=" %%C in ('".venv\Scripts\python.exe" -c "import certifi; print(certifi.where())"') do set "CERT_FILE=%%C"
if not defined SSL_CERT_FILE (
  if exist "%CERT_FILE%" set "SSL_CERT_FILE=%CERT_FILE%"
)

".venv\Scripts\python.exe" -c "import sys; print('  -> [1/2] Downloading Faster-Whisper small speech model...'); from faster_whisper import WhisperModel; WhisperModel('small', device='cpu', compute_type='int8'); print('  -> [2/2] Downloading CLIP scene model (openai/clip-vit-base-patch32)...'); from transformers import CLIPModel, CLIPProcessor; n='openai/clip-vit-base-patch32'; CLIPModel.from_pretrained(n); CLIPProcessor.from_pretrained(n); print('     AI models ready.')"
if errorlevel 1 (
  echo ERROR downloading AI models. If you see CERTIFICATE_VERIFY_FAILED, keep TLS verification enabled and set SSL_CERT_FILE if behind a corporate proxy.
  exit /b 1
)

echo.
echo Setup complete! To start Shorts Studio, run:
echo   start.bat
