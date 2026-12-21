import { parseReport, verifySignature } from "./report.js";
import { connect, submit, type PublicRun } from "./store.js";
import { badge, home, detail, stylesheet } from "./view.js";

import type { Client } from "pg";

interface Env {
  DB: { connectionString: string };
}
const maxSubmission = 65536;
function isBase64Url(value: string | null, length: number): value is string {
  return (
    value !== null && value.length === length && /^[A-Za-z0-9_-]+$/.test(value)
  );
}
const responseHeaders = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

async function submissionBody(request: Request): Promise<Uint8Array> {
  const reader = request.body?.getReader();
  if (!reader) {
    throw new Error("Missing body");
  }
  const buffer = new Uint8Array(maxSubmission);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        return buffer.subarray(0, offset);
      }
      if (offset + value.length > maxSubmission) {
        throw new RangeError("Report exceeds 64 KiB");
      }
      buffer.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function html(content: string) {
  return new Response(content, {
    headers: { ...responseHeaders, "content-type": "text/html; charset=utf-8" },
  });
}

async function handleUpload(request: Request, db: Client) {
  const key = request.headers.get("x-doctor-key");
  const signature = request.headers.get("x-doctor-signature");
  if (!isBase64Url(key, 59) || !isBase64Url(signature, 86)) {
    return Response.json(
      { error: "Supply an Ed25519 key and signature" },
      { status: 401 },
    );
  }
  let raw;
  try {
    raw = await submissionBody(request);
  } catch (error) {
    return Response.json(
      { error: "Invalid submission body" },
      { status: error instanceof RangeError ? 413 : 400 },
    );
  }
  let signer;
  try {
    signer = verifySignature(raw, key, signature);
  } catch {
    return Response.json({ error: "Invalid signature" }, { status: 401 });
  }
  let report;
  try {
    report = parseReport(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
    );
  } catch {
    return Response.json(
      { error: "Invalid or incomplete doctor report" },
      { status: 422 },
    );
  }
  await db.connect();
  const result = await submit(db, report, signer);
  return result
    ? Response.json(result, { status: result.state === "pending" ? 202 : 200 })
    : Response.json({ error: "Moderation queue is full" }, { status: 429 });
}

async function handleRun(db: Client, route: RegExpExecArray, origin: string) {
  const result = await db.query<PublicRun>(
    "SELECT id, origin, report FROM doctor_runs WHERE state = 'approved' AND id = $1",
    [route[2]],
  );
  const run = result.rows[0];
  if (!run) {
    return new Response("Run not found", { status: 404 });
  }
  if (route[1] === "api/runs") {
    return Response.json(run);
  }
  if (route[1] === "badge") {
    return new Response(badge(run), {
      headers: {
        ...responseHeaders,
        "content-type": "image/svg+xml; charset=utf-8",
        "cache-control": "public, max-age=300",
      },
    });
  }
  const series = await db.query<PublicRun>(
    `SELECT id, origin, report FROM doctor_runs WHERE state = 'approved'
      AND report->>'model' = $1 AND report->'runtime'->>'server' = $2
      AND report->'runtime'->>'weightsHash' = $3 AND report->'runtime'->>'profile' = $4
      AND report->'runtime'->>'quant' = $5 AND origin = $6
    ORDER BY started_at DESC, id LIMIT 100`,
    [
      run.report.model,
      run.report.runtime.server,
      run.report.runtime.weightsHash,
      run.report.runtime.profile,
      run.report.runtime.quant,
      run.origin,
    ],
  );
  return html(detail(run, series.rows, origin));
}

async function handleList(db: Client, url: URL) {
  const filter = url.searchParams.get("model") ?? null;
  const server = url.searchParams.get("server") ?? null;
  const runs = await db.query<PublicRun>(
    `SELECT id, origin, report FROM doctor_runs WHERE state = 'approved'
    AND (NULLIF($1::text, '') IS NULL OR report->>'model' = $1)
    AND (NULLIF($2::text, '') IS NULL OR report->'runtime'->>'server' = $2)
  ORDER BY (origin = 'reference') DESC, started_at DESC, id LIMIT 200`,
    [filter, server],
  );
  return url.pathname === "/api/runs"
    ? Response.json({ runs: runs.rows })
    : html(home(runs.rows, filter, server));
}

function staticRoute(request: Request, path: string): Response | undefined {
  if (request.method !== "GET") {
    return undefined;
  }
  if (path === "/healthz") {
    return Response.json({ ok: true });
  }
  if (path === "/style.css") {
    return new Response(stylesheet, {
      headers: {
        ...responseHeaders,
        "content-type": "text/css; charset=utf-8",
      },
    });
  }
  return undefined;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const direct = staticRoute(request, url.pathname);
    if (direct) {
      return direct;
    }
    const upload =
      request.method + " " + url.pathname === "POST /api/submissions";
    const runRoutes =
      /^\/(runs|api\/runs|badge)\/([a-f0-9]{64})(?:\.svg)?$/.exec(url.pathname);
    const isList = ["/", "/api/runs"].includes(url.pathname);
    if (!upload && (request.method !== "GET" || !(isList || runRoutes))) {
      return new Response("Not found", { status: 404 });
    }
    const db = connect(env.DB.connectionString);
    try {
      if (upload) {
        return await handleUpload(request, db);
      }
      await db.connect();
      return await (runRoutes
        ? handleRun(db, runRoutes, url.origin)
        : handleList(db, url));
    } catch (error) {
      console.error(
        "Doctor database request failed",
        error instanceof Error ? error.name : "unknown",
      );
      return Response.json(
        { error: "Matrix database unavailable" },
        { status: 503 },
      );
    } finally {
      await db.end();
    }
  },
};
