@echo off
setlocal
cd /d "%~dp0"

if exist "%~dp0HeyangPanLauncher.exe" goto use_exe
if exist "%~dp0start-workbench.vbs" goto use_vbs
goto fallback_node

:use_exe
start "" "%~dp0HeyangPanLauncher.exe" spare-laptop %*
exit /b 0

:use_vbs
start "" wscript.exe //nologo "%~dp0start-workbench.vbs" spare-laptop %*
exit /b 0

:fallback_node
if exist "%~dp0runtime\node" set "PATH=%~dp0runtime\node;%PATH%"
if exist "%~dp0bin" set "PATH=%~dp0bin;%PATH%"
set "NODE_EXE="
if exist "%~dp0runtime\node\node.exe" set "NODE_EXE=%~dp0runtime\node\node.exe"
if defined NODE_EXE goto run_node
where node >nul 2>nul
if errorlevel 1 goto no_node
set "NODE_EXE=node"

:run_node
"%NODE_EXE%" "%~dp0scripts\start-spare-laptop.mjs" --daemon --open %*
exit /b %errorlevel%

:no_node
echo [ERROR] Node.js 22.13+ is required.
echo [INFO]  Or use the Win64 Full-Portable Green Edition with bundled runtime.
echo [INFO]  Download Node.js: https://nodejs.org/
pause
exit /b 1
