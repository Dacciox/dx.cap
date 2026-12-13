# Downloads the same FFmpeg build the release uses and puts it where
# `npm run dev` / `npm run build` expect it. Run once after cloning:
#   powershell -ExecutionPolicy Bypass -File scripts\get-ffmpeg.ps1
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $root "src-tauri\binaries\ffmpeg-x86_64-pc-windows-msvc.exe"
if (Test-Path $dest) { Write-Host "FFmpeg already present: $dest"; exit 0 }

$url = "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip"
$tmp = Join-Path $env:TEMP "cliptrim-ffmpeg"
Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory $tmp | Out-Null
Write-Host "Downloading FFmpeg (~150 MB)..."
$ProgressPreference = "SilentlyContinue"   # makes Invoke-WebRequest much faster
Invoke-WebRequest $url -OutFile "$tmp\ffmpeg.zip"
Expand-Archive "$tmp\ffmpeg.zip" -DestinationPath $tmp
$exe = Get-ChildItem $tmp -Recurse -Filter ffmpeg.exe | Select-Object -First 1
New-Item -ItemType Directory (Split-Path $dest) -Force | Out-Null
Copy-Item $exe.FullName $dest
Remove-Item $tmp -Recurse -Force
Write-Host "Done: $dest"
