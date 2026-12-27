ToolBridge
==========

Everything ToolBridge needs is in this folder, including Node.js. Nothing is
installed or downloaded.

1. Copy .env.example to .env and set BACKEND_LLM_API_KEY in it. An Ollama
   backend needs no key.
2. In config.json, set your backend: "defaultMode" and "defaultBaseUrls"
   under "backends". docs/LEGACY.md explains the settings.
   A certificate that the system trusts works for the backend too.
3. Start it:

     ./toolbridge.sh

It listens on port 3100, and only this computer can connect. To let other
devices in, set TOOLBRIDGE_API_KEYS and PROXY_HOST=0.0.0.0 in .env.
Stop it with Ctrl+C.

To upgrade, extract the new version into another folder and copy your .env
and your config.json changes over.

ToolBridge Doctor, which tests a local inference server:

     ./node/node dist/src/cli.js doctor --help
