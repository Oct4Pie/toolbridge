import { Client } from "pg";

import { digest, type MatrixReport } from "./report.js";

export interface PublicRun {
  id: string;
  origin: "reference" | "community";
  report: MatrixReport;
}

export function connect(connectionString: string): Client {
  return new Client({
    connectionString,
    connectionTimeoutMillis: 5000,
    query_timeout: 8000,
  });
}

export async function save(
  client: Client,
  report: MatrixReport,
  submitter: string | null,
) {
  const canonical = {
    ...report,
    results: [...report.results].sort((a, b) => a.id.localeCompare(b.id)),
  };
  const id = digest(JSON.stringify(canonical));
  const state = submitter ? "pending" : "approved";
  const origin = submitter ? "community" : "reference";
  // A reference report replaces an upload of the same report.
  const onConflict = submitter
    ? "DO NOTHING"
    : "DO UPDATE SET state = 'approved', origin = 'reference', submitter = NULL";
  const result = await client.query<{ state: string }>(
    `INSERT INTO doctor_runs (id, report, started_at, state, origin, submitter)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) ${onConflict} RETURNING state`,
    [id, report, report.startedAt, state, origin, submitter],
  );
  if (result.rows[0]) {
    return { id, state };
  }
  const existing = await client.query<{ state: string }>(
    "SELECT state FROM doctor_runs WHERE id = $1",
    [id],
  );
  return { id, state: existing.rows[0]?.state ?? state };
}

export async function submit(
  client: Client,
  report: MatrixReport,
  submitter: string,
) {
  await client.query("BEGIN");
  try {
    // Serialize queue capacity checks. This lock lasts only for this transaction.
    await client.query("SELECT pg_advisory_xact_lock(1679804310)");
    const counts = await client.query<{ total: string; per_key: string }>(
      `SELECT count(*) AS total, count(*) FILTER (WHERE submitter = $1) AS per_key
       FROM doctor_runs WHERE state = 'pending'`,
      [submitter],
    );
    const count = counts.rows[0];
    if (!count || Number(count.total) >= 1000 || Number(count.per_key) >= 25) {
      await client.query("ROLLBACK");
      return null;
    }
    const result = await save(client, report, submitter);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
