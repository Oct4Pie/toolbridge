#!/bin/sh
# Start ToolBridge from this folder, which holds its config.json and .env.
# --use-system-ca also trusts the certificate authorities that the system trusts.
cd "$(dirname "$0")" || exit 1
exec ./node/node --use-system-ca --no-deprecation dist/src/index.js
