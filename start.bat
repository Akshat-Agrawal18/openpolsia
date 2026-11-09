@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [openpolsia] Node.js was not found on PATH.
  echo [openpolsia] Install Node 22.18+ from https://nodejs.org and run this again.
  exit /b 1
)

node scripts\start.mjs %*
endlocal
