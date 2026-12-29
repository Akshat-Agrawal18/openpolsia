@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Please install Node.js from https://nodejs.org, then run this again. & pause & exit /b 1)
node link.mjs
pause
