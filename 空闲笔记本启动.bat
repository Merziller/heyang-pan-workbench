@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js 22.13+ is required. Please install from https://nodejs.org/
  pause
  exit /b 1
)

if exist "%~dp0start-workbench.vbs" (
  start "" wscript.exe //nologo "%~dp0start-workbench.vbs" spare-laptop
  exit /b 0
)

node "%~dp0scripts\start-spare-laptop.mjs" --daemon --open
exit /b %errorlevel%
