@echo off
title Clip Trimmer (dev)
cd /d "%~dp0"
echo Getting the latest changes...
git pull --ff-only
if errorlevel 1 echo git pull failed, starting the current version anyway.
call npm install --no-audit --no-fund --loglevel=error
call npm run dev
if errorlevel 1 pause
