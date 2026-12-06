# Deploy on a VPS

Runs ToolBridge with Docker Compose behind an existing Traefik reverse proxy, which handles
TLS. The defaults match a [Coolify](https://coolify.io) server; other Traefik setups can
override the network, entrypoint and resolver names in `.env`.

```bash
git clone https://github.com/Oct4Pie/toolbridge.git
cd toolbridge/deploy
cp .env.example .env      # set TOOLBRIDGE_DOMAIN, BACKEND_LLM_API_KEY, TOOLBRIDGE_API_KEYS
docker compose up -d --build
curl "https://$TOOLBRIDGE_DOMAIN/healthz"
```

No domain? `<name>.<server-ip>.sslip.io` resolves to the server without any DNS setup.

To update, run the following.

```bash
git pull && docker compose up -d --build
```

## Without Traefik

Drop the `labels` and `networks` sections and publish the port to localhost, and use your own reverse proxy.

```yaml
    ports:
      - "127.0.0.1:3100:3100"
```

Streaming responses need a proxy that doesn't buffer (`proxy_buffering off` in nginx).
