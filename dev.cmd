@echo off
title dx.cap (dev)
cd /d "%~dp0"
echo Getting the latest changes...
git pull --ff-only
if errorlevel 1 (
  echo.
  echo ==== git pull FAILED, so you are NOT on the latest version. See the message above. ====
  pause
)
git log -1 --format="Running commit %%h: %%s"
call npm install --no-audit --no-fund --loglevel=error
call npm run dev
if errorlevel 1 pause
