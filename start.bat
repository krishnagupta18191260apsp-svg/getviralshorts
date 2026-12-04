@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
  echo ERROR: Shorts Studio is not set up yet. Run setup.bat first.
  exit /b 1
)
if not exist "node_modules" (
  echo ERROR: Node dependencies missing. Run setup.bat first.
  exit /b 1
)

where ffmpeg >nul 2>&1
if errorlevel 1 (
  echo ERROR: ffmpeg must be installed and on your PATH.
  exit /b 1
)
where ffprobe >nul 2>&1
if errorlevel 1 (
  echo ERROR: ffprobe must be installed and on your PATH.
  exit /b 1
)

echo Starting Shorts Studio (localhost only)...
echo Open in your browser once ready: http://127.0.0.1:5173/
echo Press Ctrl+C to stop.
call npm run dev
