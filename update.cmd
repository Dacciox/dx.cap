@echo off
setlocal
title dx.cap update
rem Usage: update.cmd [destination folder]
rem Pulls the latest code, builds the portable app if anything changed,
rem copies it into the destination folder and launches it.
set "DEST=%~1"
if "%DEST%"=="" set "DEST=%~dp0portable"
if "%DEST:~-1%"=="\" set "DEST=%DEST:~0,-1%"
if not exist "%DEST%" mkdir "%DEST%"
cd /d "%~dp0"

echo Getting the latest changes...
git pull --ff-only
if errorlevel 1 echo git pull failed, using the code you already have.

for /f %%h in ('git rev-parse HEAD') do set "HEAD=%%h"
set "STAMP="
if exist "%DEST%\.build-commit" set /p STAMP=<"%DEST%\.build-commit"
if "%STAMP%"=="%HEAD%" if exist "%DEST%\dxcap.exe" (
  echo Already up to date.
  goto launch
)

echo Building the new version. The first build takes a few minutes, later ones are quicker.
call npm install --no-audit --no-fund --loglevel=error
call npm run build
if errorlevel 1 (
  echo.
  echo Build failed. The old version was left in place.
  pause
  exit /b 1
)

:waitclose
tasklist /fi "imagename eq dxcap.exe" 2>nul | find /i "dxcap.exe" >nul
if not errorlevel 1 (
  echo dx.cap is still open. Close it, then press any key to finish updating.
  pause >nul
  goto waitclose
)
if exist "%DEST%\Clip Trimmer.exe" del "%DEST%\Clip Trimmer.exe" 2>nul
copy /y "src-tauri\target\release\dxcap.exe" "%DEST%\dxcap.exe" >nul
copy /y "src-tauri\target\release\ffmpeg.exe" "%DEST%\ffmpeg.exe" >nul
>"%DEST%\.build-commit" echo %HEAD%
echo Updated.

:launch
start "" "%DEST%\dxcap.exe"
