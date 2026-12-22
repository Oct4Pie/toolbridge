#!/bin/sh
# Start ToolBridge from this folder, which holds its config.json and .env.
cd "$(dirname "$0")" || exit 1
exec ./node/node --no-deprecation dist/src/index.js
