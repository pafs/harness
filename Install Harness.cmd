@echo off
rem Double-click to install or update Harness on this PC. Safe to run again.
cd /d "%~dp0"
if not exist "%~dp0setup-windows.ps1" (
  echo Unzip harness-windows.zip first: right-click it, Extract All, pick the folder Harness should live in,
  echo then double-click Install Harness.cmd in that folder. Running it from inside the zip does not work.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-windows.ps1"
pause
