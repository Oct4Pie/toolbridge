# Standalone proxy on a VPS

This Compose file uses an existing Traefik proxy for TLS. The defaults match Coolify.
Set the Traefik network, entrypoint, and resolver in `.env` if your host uses other names.

```sh
git clone https://github.com/Oct4Pie/toolbridge.git
cd toolbridge/deploy
cp .env.example .env
```

Set `TOOLBRIDGE_DOMAIN`, `BACKEND_LLM_API_KEY`, and `TOOLBRIDGE_API_KEYS`.
Point the domain at the host or use `<name>.<server-ip>.sslip.io`.

```sh
docker compose up -d --build
curl "https://$TOOLBRIDGE_DOMAIN/healthz"
```

To update, pull the latest changes and rerun `docker compose up -d --build`.
With another reverse proxy, remove the Traefik labels and network and publish
`127.0.0.1:3100:3100`. Disable buffering for streaming responses.
