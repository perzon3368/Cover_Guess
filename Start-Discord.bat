@echo off
title Cover Guess - Discord server
cd /d "%~dp0"
if not defined PORT set PORT=3001

where node >nul 2>nul
if errorlevel 1 (echo Node.js is not installed. Get the LTS version from https://nodejs.org & pause & exit /b)

if not exist .env (
  copy .env.example .env >nul
  echo Created .env - fill in your Discord keys, save it, then run this again.
  notepad .env
  exit /b
)

if not exist node_modules (
  echo Installing packages...
  call npm install || (pause & exit /b)
)
if not exist public\vendor\discord-sdk.js (
  call npm run build || (pause & exit /b)
)

where cloudflared >nul 2>nul
if errorlevel 1 (
  echo.
  echo cloudflared is not installed. Install it with:  winget install --id Cloudflare.cloudflared
  echo then close this window and run Start-Discord.bat again.
  pause & exit /b
)

echo Opening the tunnel in a second window. Copy the https://....trycloudflare.com address it shows
echo into the Developer Portal (see SETUP-DISCORD.md step 5).
start "Cover Guess tunnel - copy the trycloudflare.com address" cloudflared tunnel --url http://localhost:%PORT%
echo.
node server\server.js
pause
