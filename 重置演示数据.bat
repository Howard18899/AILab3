@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Please install Node.js 22.23.4 or newer.
  pause
  exit /b 1
)
echo This will back up demo-data and create a new set of demo classes.
choice /C YN /N /M "Continue? [Y/N] "
if errorlevel 2 exit /b 0
node scripts/demo.mjs --reset --open
if errorlevel 1 pause
