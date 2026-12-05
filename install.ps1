# One-command installer for Shorts Studio on Windows 10/11.
# Installs Git, Node.js, Python 3.12 and FFmpeg with winget if missing, downloads the project,
# runs setup, then starts the app and prints the localhost link.
$ErrorActionPreference = "Stop"
$RepoUrl = "https://github.com/krishnagupta18191260apsp-svg/getviralshorts.git"
$Dir = if ($env:GVS_DIR) { $env:GVS_DIR } else { Join-Path $HOME "getviralshorts" }

function Have($name) { [bool](Get-Command $name -ErrorAction SilentlyContinue) }
function Refresh-Path {
    $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
}
function Python-Ok {
    try { return ((& python --version 2>&1) -match "Python 3\.(10|11|12)") } catch { return $false }
}
function Node-Ok {
    try { return ([int]((& node -p "process.versions.node.split('.')[0]" 2>$null)) -ge 18) } catch { return $false }
}
function Install($id) {
    Write-Host "`n==> Installing $id"
    winget install --id $id -e --accept-package-agreements --accept-source-agreements
}

if (-not (Have winget)) {
    throw "winget was not found. Update 'App Installer' in the Microsoft Store, or install Git, Node.js, Python 3.12 and FFmpeg yourself, then run setup.bat and start.bat."
}
if (-not (Have git))    { Install "Git.Git" }
if (-not (Node-Ok))     { Install "OpenJS.NodeJS.LTS" }
if (-not (Python-Ok))   { Install "Python.Python.3.12" }
if (-not (Have ffmpeg)) { Install "Gyan.FFmpeg" }
Refresh-Path

foreach ($tool in @("git", "node", "ffmpeg")) {
    if (-not (Have $tool)) { throw "$tool was installed but is not found yet. Close this window, open a new PowerShell, and run the command again." }
}
if (-not (Python-Ok)) { throw "Python 3.10-3.12 was installed but is not found yet. Close this window, open a new PowerShell, and run the command again." }

Write-Host "`n==> Getting Shorts Studio into $Dir"
if (Test-Path (Join-Path $Dir ".git")) {
    git -C $Dir pull --ff-only
    if ($LASTEXITCODE -ne 0) { Write-Host "Could not update; using the copy you already have." }
} elseif (Test-Path $Dir) {
    throw "$Dir already exists and is not this project. Move it, or set GVS_DIR to another folder."
} else {
    git clone $RepoUrl $Dir
    if ($LASTEXITCODE -ne 0) { throw "git clone failed." }
}
Set-Location $Dir

Write-Host "`n==> Setting up. This downloads several GB of AI models and can take 10 to 30+ minutes."
cmd /c setup.bat
if ($LASTEXITCODE -ne 0) { throw "setup.bat failed. Scroll up to see why." }
Write-Host "`n==> Starting. Open the localhost link printed below in your browser. Close this window to stop."
Write-Host "Next time, run:  cd `"$Dir`"; .\start.bat"
cmd /c start.bat
