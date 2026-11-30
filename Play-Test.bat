@echo off
title Cover Guess - local test
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org then run this again.
  pause
  exit /b
)
set ALLOW_GUEST=true
if not defined PORT set PORT=3001
echo Starting Cover Guess on http://localhost:%PORT% ...
echo Close this window to stop it.
start "" cmd /c "timeout /t 2 >nul & start http://localhost:%PORT%"
node server\server.js
pause
