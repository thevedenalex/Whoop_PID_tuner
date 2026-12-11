@echo off
cd /d "%~dp0app"
set "PIDLAB_NODE=node.exe"
where node.exe >nul 2>nul
if errorlevel 1 set "PIDLAB_NODE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
"%PIDLAB_NODE%" node_modules\vite\bin\vite.js --host 127.0.0.1 --open
if errorlevel 1 pause
