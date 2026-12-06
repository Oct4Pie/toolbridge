# Deployment

## ToolBridge proxy on a VPS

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

### Without Traefik

Drop the `labels` and `networks` sections and publish the port to localhost, and use your own reverse proxy.

```yaml
    ports:
      - "127.0.0.1:3100:3100"
```

Streaming responses need a proxy that doesn't buffer (`proxy_buffering off` in nginx).

## Doctor matrix

Run these commands from the repository root. Create a Neon database or branch and export its pooled URL as `DATABASE_URL`
and direct URL as `DATABASE_URL_UNPOOLED`. Enable Workers and Hyperdrive in
Cloudflare.

```sh
npm ci
npm run build
node scripts/doctor-db.mjs migrate
node scripts/doctor-db.mjs seed
npx wrangler login
npx wrangler hyperdrive create toolbridge-doctor \
  --connection-string "$DATABASE_URL" --caching-disabled
```

Replace the zeroed Hyperdrive ID in `wrangler.jsonc` with the returned ID.
Deploy and set `WORKER_URL` to the URL Wrangler prints.

```sh
npx wrangler deploy
curl -fsS "$WORKER_URL/api/runs"
```

Set a rate limit on `POST /api/submissions` before opening it to the internet.
Postgres allows 1,000 pending runs total and 25 per signing key.

### Submit and review

Use a report from `.doctor/results/` or run Doctor with `--server`,
`--version`, `--quant`, `--weights-hash`, `--template-hash`, and `--profile`.
Record hardware, context size, and serving flags in the profile. For
llama-server, hash the GGUF with `shasum -a 256 file.gguf` and the template with
`curl -fsS "$SERVER_URL/props" | jq -jr '.chat_template' | shasum -a 256`.

```sh
mkdir -p .doctor
node dist/src/cli.js doctor keygen --key .doctor/submit.pem
node dist/src/cli.js doctor upload --url "$WORKER_URL" \
  --key .doctor/submit.pem --report "$REPORT_FILE"
```

The local site URL works too. Upload returns a run ID. Review pending reports
using the direct database URL, then approve or reject the ID. Only approved
runs appear in the matrix.

```sh
node scripts/doctor-db.mjs pending
node scripts/doctor-db.mjs approve "$RUN_ID"
node scripts/doctor-db.mjs reject "$RUN_ID"
```
