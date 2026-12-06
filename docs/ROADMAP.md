# Operating the matrix

## Deploy to Cloudflare Workers and Neon

Provision a Neon database or branch and open its Connect panel. Export `DATABASE_URL` from the pooled connection option and `DATABASE_URL_UNPOOLED` from the direct option. Use a Cloudflare account with Workers and Hyperdrive enabled.

```sh
npm ci
npm run build
node scripts/doctor-db.mjs migrate
node scripts/doctor-db.mjs seed
npx wrangler login
npx wrangler hyperdrive create toolbridge-doctor \
  --connection-string "$DATABASE_URL" --caching-disabled
```

Copy the Hyperdrive ID from that command into `wrangler.jsonc` in place of the all-zero ID. Then deploy and verify using the Worker URL printed by Wrangler.

```sh
npx wrangler deploy
curl -fsS "$WORKER_URL/api/runs"
```

Use the direct URL for migrations, seeding, and moderation. Requests go through the Worker Hyperdrive binding. Caching is disabled so an approval immediately appears in reads. Before opening submissions to the internet, set a Cloudflare rate limit on `POST /api/submissions` appropriate to the reviewer capacity. The database caps pending rows at 1,000 total and 25 per key.

## Submit and moderate runs

For a run from the matrix runner, use its JSON from `.doctor/results/`. For a manually managed server, include `--server`, `--version`, `--quant`, `--template-hash`, `--weights-hash`, and `--profile` when running Doctor. For llama-server, hash the GGUF bytes with `shasum -a 256 file.gguf` and the exact reported template with `curl -fsS "$SERVER_URL/props" | jq -jr '.chat_template' | shasum -a 256`. The profile should describe hardware, context size, and serving flags that affect comparisons.

```sh
mkdir -p .doctor
node dist/src/cli.js doctor keygen --key .doctor/submit.pem
node dist/src/cli.js doctor upload --url "$WORKER_URL" \
  --key .doctor/submit.pem --report "$REPORT_FILE"
```

Use a local site URL instead of `WORKER_URL` to try the same flow on loopback. Ed25519 signs the exact report bytes. A valid upload returns a receipt with a run ID and state. Only approved results appear publicly. Moderators can inspect pending report contents and approve or reject an ID using the direct database URL.

```sh
node scripts/doctor-db.mjs pending
node scripts/doctor-db.mjs approve "$RUN_ID"
# Or record a rejection.
node scripts/doctor-db.mjs reject "$RUN_ID"
```

A signature links a payload to a key. Review the metadata, reported outcomes, and comparability before publication. For a credible regression, repeat the earlier and later builds on the same hardware and settings and keep the minimal request with the report.

## Next releases

- Run the nightly workflow from the repository's default branch to check the latest public releases. It uses CPU inference on the hosted Mac runner. Import reviewed workflow artifacts with `node scripts/doctor-db.mjs seed /path/to/reports`. A run ID incorporates its timestamp and complete set of results, so repeat measurements remain visible.
- Add multi-run comparisons and release order metadata for prereleases. The current UI sorts numeric version strings and compares with the preceding measured version in its series. The matrix lists up to 200 approved runs per filter and each detail page uses up to 100 recent runs.
- Build a repair experiment on ToolBridge's existing proxy path. Measure recovered calls and false positives before offering opt-in repair.
