import { createHash, createPublicKey, verify } from "node:crypto";

import { probesFor, protocols } from "./probes.js";
import { object } from "./wire.js";

import type { Report } from "./doctor.js";

export interface Runtime {
  server: string;
  version: string;
  quant: string;
  templateHash: string;
  weightsHash: string;
  profile: string;
}

export type MatrixReport = Report & { runtime: Runtime };

const ids = new Set(
  protocols.flatMap((protocol) =>
    ["json", "sse"].flatMap((mode) =>
      probesFor(protocol).map((probe) => `${protocol}/${mode}/${probe.id}`),
    ),
  ),
);
const labels = new Set([
  "pass",
  "server/parser bug",
  "model failure",
  "inconclusive",
  "unsupported",
]);
const controls = new Set(["unneeded", "pass", "fail", "unavailable"]);

/** Postgres can't store NUL or half of a surrogate pair. */
function safeString(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !/[\u0000-\u001f\u007f\p{Surrogate}]/u.test(value)
  );
}
function hash(value: unknown) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

const lengths = { server: 32, version: 64, quant: 32, profile: 200 };

export function runtimeFields(runtime: Record<string, unknown>): Runtime {
  for (const [field, max] of Object.entries(lengths)) {
    if (!safeString(runtime[field], max)) {
      throw new Error(
        `Invalid ${field}: use 1–${max} characters without control characters.`,
      );
    }
  }
  for (const field of ["templateHash", "weightsHash"]) {
    if (!hash(runtime[field])) {
      throw new Error(
        `Invalid ${field}: use the 64 hex digits of a SHA-256 digest.`,
      );
    }
  }
  const { server, version, quant, templateHash, weightsHash, profile } =
    runtime;
  return {
    server,
    version,
    quant,
    templateHash,
    weightsHash,
    profile,
  } as Runtime;
}

function validTimestamp(value: unknown): value is string {
  return (
    safeString(value, 24) &&
    // Postgres has no year 0.
    /^(?!0000)\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

function isLabel(value: unknown, allowed: Set<string>): boolean {
  return typeof value === "string" && allowed.has(value);
}

function duration(value: unknown): boolean {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 3_600_000
  );
}

function validateResult(result: unknown, seen: Set<string>) {
  const { id, verdict, detail, control, ms } = object(result);
  if (
    typeof id !== "string" ||
    !ids.has(id) ||
    seen.has(id) ||
    !safeString(detail, 300)
  ) {
    throw new Error("Invalid or duplicate check result.");
  }
  if (!isLabel(verdict, labels) || !isLabel(control, controls)) {
    throw new Error("Invalid check verdict or control.");
  }
  if (!duration(ms)) {
    throw new Error("Invalid check duration.");
  }
  seen.add(id);
  return { id, verdict, detail, control, ms } as Report["results"][number];
}

export function parseReport(value: unknown): MatrixReport {
  const body = object(value);
  const { suite, model, startedAt, results } = body;
  if (
    suite !== "doctor/1" ||
    !safeString(model, 160) ||
    !validTimestamp(startedAt) ||
    !Array.isArray(results) ||
    results.length !== ids.size
  ) {
    throw new Error("Expected a complete doctor/1 report.");
  }
  const seen = new Set<string>();
  return {
    suite,
    model,
    startedAt,
    runtime: runtimeFields(object(body["runtime"])),
    results: results.map((result) => validateResult(result, seen)),
  };
}

export const digest = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");

export function verifySignature(
  raw: Uint8Array,
  publicKey: string,
  signature: string,
): string {
  const key = createPublicKey({
    key: Buffer.from(publicKey, "base64url"),
    format: "der",
    type: "spki",
  });
  if (
    key.asymmetricKeyType !== "ed25519" ||
    !verify(null, raw, key, Buffer.from(signature, "base64url"))
  ) {
    throw new Error("Invalid Ed25519 signature.");
  }
  return digest(key.export({ format: "der", type: "spki" }));
}
