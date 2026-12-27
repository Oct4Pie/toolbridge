@echo off
rem Start ToolBridge from this folder, which holds its config.json and .env.
rem --use-system-ca also trusts the certificate authorities that Windows trusts.
cd /d "%~dp0"
node\node.exe --use-system-ca --no-deprecation dist\src\index.js
