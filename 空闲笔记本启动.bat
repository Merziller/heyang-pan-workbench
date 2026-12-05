@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

if exist "%~dp0runtime\node" set "PATH=%~dp0runtime\node;%PATH%"
if exist "%~dp0bin" set "PATH=%~dp0bin;%PATH%"

set "NODE_EXE="
if exist "%~dp0runtime\node\node.exe" (
  set "NODE_EXE=%~dp0runtime\node\node.exe"
) else (
  where node >nul 2>nul
  if errorlevel 1 (
    echo [ERROR] Node.js 22.13+ is required (or use the Win64 Full-Portable Green Edition with bundled runtime).
    echo [INFO]  Download Node.js: https://nodejs.org/
    pause
    exit /b 1
  )
  set "NODE_EXE=node"
)

if exist "%~dp0start-workbench.vbs" (
  start "" wscript.exe //nologo "%~dp0start-workbench.vbs" spare-laptop
  exit /b 0
)

"%NODE_EXE%" "%~dp0scripts\start-spare-laptop.mjs" --daemon --open
exit /b %errorlevel%
