@echo off
rem Start ToolBridge from this folder, which holds its config.json and .env.
cd /d "%~dp0"
node\node.exe --no-deprecation dist\src\index.js
