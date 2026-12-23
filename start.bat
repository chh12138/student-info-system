@echo off
title Student Info System - Local Server
cd /d "%~dp0server"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install LTS from https://nodejs.org
  pause
  exit /b 1
)

if not exist "node_modules\express" (
  echo [INFO] First run: installing dependencies, please wait...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed. Check your network and try again.
    pause
    exit /b 1
  )
)

echo.
echo   Starting local server: http://localhost:3000
echo   Browser will open shortly. Close this window or press Ctrl+C to stop.
echo.

start "" /b powershell -NoProfile -Command "Start-Sleep -Seconds 2; Start-Process 'http://localhost:3000'"

node server.js

echo.
echo [STOPPED] If EADDRINUSE appeared above, a server is already using port 3000.
pause
