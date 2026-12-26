import assert from "node:assert/strict";
import { execFile as exec } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { sign, createPrivateKey } from "node:crypto";
import { promisify } from "node:util";

const execFile = promisify(exec);
const [, , url, scratch] = process.argv;
const cli = (...args) =>
  execFile(process.execPath, ["dist/src/cli.js", "doctor", ...args]);
const database = (...args) =>
  execFile(process.execPath, ["scripts/doctor-db.mjs", ...args]);

const get = (path) => fetch(url + path, { signal: AbortSignal.timeout(5000) });
const runs = async () => (await (await get("/api/runs")).json()).runs;
const seeded = await runs();
assert.ok(seeded.length >= 12);
const servers = new Set(seeded.map((run) => run.report.runtime.server));
assert.ok(servers.has("ollama") && servers.has("llama.cpp"));
assert.equal((await get("/")).status, 200);
assert.match(await (await get("/")).text(), /compatibility matrix/);
assert.equal(
  (await (await get("/api/runs?model=unknown")).json()).runs.length,
  0,
);
assert.match(
  await (await get("/runs/" + seeded[0].id)).text(),
  /Template SHA-256/,
);
assert.match(
  (await get("/badge/" + seeded[0].id + ".svg")).headers.get("content-type"),
  /^image\/svg\+xml/,
);

await database("migrate");
await database("seed");
assert.equal((await runs()).length, seeded.length);

const key = resolve(scratch, "ed25519.pem");
const reportFile = resolve(scratch, "run.json");
const { stdout: publicKey } = await cli("keygen", "--key", key);
const privateKey = createPrivateKey(await readFile(key));
const communityReport = {
  ...seeded[0].report,
  model: "<test-community>",
  startedAt: new Date().toISOString(),
};
await writeFile(reportFile, JSON.stringify(communityReport));

const upload = async () =>
  JSON.parse(
    (await cli("upload", "--url", url, "--key", key, "--report", reportFile))
      .stdout,
  );
const submitted = await upload();
assert.equal(submitted.state, "pending");
await writeFile(reportFile, JSON.stringify(communityReport, null, 2));
assert.deepEqual(await upload(), submitted);
assert.equal((await runs()).length, seeded.length);
assert.equal((await get("/api/runs/" + submitted.id)).status, 404);
const raw = Buffer.from(JSON.stringify(communityReport));
const headers = {
  "x-doctor-key": publicKey.trim(),
  "x-doctor-signature": sign(null, raw, privateKey).toString("base64url"),
};
const post = (body, headers) =>
  fetch(url + "/api/submissions", { method: "POST", headers, body });
assert.equal(
  (await post(Buffer.concat([raw, Buffer.from(" ")]), headers)).status,
  401,
);
assert.equal((await post(Buffer.alloc(65537), headers)).status, 413);
for (const change of [
  { results: communityReport.results.slice(1) },
  { model: "half an emoji \ud83d" },
  { startedAt: "0000-01-01T00:00:00.000Z" },
]) {
  const invalid = Buffer.from(JSON.stringify({ ...communityReport, ...change }));
  const response = await post(invalid, {
    ...headers,
    "x-doctor-signature": sign(null, invalid, privateKey).toString("base64url"),
  });
  assert.equal(response.status, 422, Object.keys(change)[0]);
}
const pending = JSON.parse((await database("pending")).stdout);
assert.equal(pending[0].id, submitted.id);
await database("approve", submitted.id);
assert.equal((await runs()).length, seeded.length + 1);
assert.equal((await get("/api/runs/" + submitted.id)).status, 200);
assert.match(
  await (await get("/runs/" + submitted.id)).text(),
  /&lt;test-community&gt;/,
);
await writeFile(
  reportFile,
  JSON.stringify({ ...communityReport, model: "rejected-fixture" }),
);
const rejected = await upload();
await database("reject", rejected.id);
assert.equal((await get("/api/runs/" + rejected.id)).status, 404);

// A reference report counts, even if someone uploaded it before it was seeded.
const reference = { ...communityReport, model: "uploaded-before-seeding" };
await writeFile(reportFile, JSON.stringify(reference));
const early = await upload();
assert.equal(early.state, "pending");
const seeds = resolve(scratch, "seeds");
await mkdir(seeds);
await writeFile(resolve(seeds, "run.json"), JSON.stringify(reference));
await database("seed", seeds);
const loaded = await get("/api/runs/" + early.id);
assert.equal(loaded.status, 200);
assert.equal((await loaded.json()).origin, "reference");
assert.equal((await upload()).state, "approved");
console.log(
  `Worker integration passed with ${seeded.length} reference runs, signed uploads, replay, approval, and rejection.`,
);
