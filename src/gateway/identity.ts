import { createHash, randomBytes, randomUUID } from "node:crypto";

import pg from "pg";

export interface GatewayKey {
  id: string;
  tenantId: string;
  models: string[];
  rpm: number;
  tpm: number;
}

const keyPattern = /^tbk_[A-Za-z0-9_-]{43}$/;

function digest(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

export class IdentityStore {
  private readonly pool: pg.Pool;

  constructor(url: string) {
    this.pool = new pg.Pool({
      connectionString: url,
      max: 16,
      connectionTimeoutMillis: 1500,
      statement_timeout: 1500,
      query_timeout: 2000,
    });
    this.pool.on("error", () =>
      process.stderr.write('{"event":"postgres_idle_error"}\n'),
    );
  }

  async migrate(): Promise<void> {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(58274761)");
      await db.query(`
        CREATE TABLE IF NOT EXISTS tenants (
          id uuid PRIMARY KEY,
          name text NOT NULL UNIQUE,
          created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS api_keys (
          id uuid PRIMARY KEY,
          tenant_id uuid NOT NULL REFERENCES tenants(id),
          digest bytea NOT NULL UNIQUE CHECK (octet_length(digest) = 32),
          models text[] NOT NULL CHECK (cardinality(models) > 0),
          rpm integer NOT NULL CHECK (rpm > 0),
          tpm integer NOT NULL CHECK (tpm > 0),
          created_at timestamptz NOT NULL DEFAULT now(),
          revoked_at timestamptz
        );
      `);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  }

  async createTenant(name: string): Promise<string> {
    if (!name.trim() || name.length > 120) {
      throw new Error("Invalid tenant name");
    }
    const id = randomUUID();
    await this.pool.query("INSERT INTO tenants (id, name) VALUES ($1, $2)", [
      id,
      name,
    ]);
    return id;
  }

  async issueKey(
    tenantId: string,
    models: string[],
    rpm: number,
    tpm: number,
  ): Promise<{ id: string; secret: string }> {
    if (
      !models.length ||
      models.some((model) => !model.trim() || model.length > 200)
    ) {
      throw new Error("Provide at least one valid model ID");
    }
    for (const limit of [rpm, tpm]) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 2_147_483_647) {
        throw new Error("Limits must be positive 32-bit integers");
      }
    }
    const id = randomUUID();
    const secret = `tbk_${randomBytes(32).toString("base64url")}`;
    await this.pool.query(
      "INSERT INTO api_keys (id, tenant_id, digest, models, rpm, tpm) VALUES ($1, $2, $3, $4, $5, $6)",
      [id, tenantId, digest(secret), models, rpm, tpm],
    );
    return { id, secret };
  }

  async revokeKey(id: string): Promise<boolean> {
    const result = await this.pool.query(
      "UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL",
      [id],
    );
    return result.rowCount === 1;
  }

  async authenticate(
    secret: string | undefined,
  ): Promise<GatewayKey | undefined> {
    if (!secret || !keyPattern.test(secret)) {
      return undefined;
    }
    const result = await this.pool.query<GatewayKey>(
      'SELECT id, tenant_id AS "tenantId", models, rpm, tpm FROM api_keys WHERE digest = $1 AND revoked_at IS NULL',
      [digest(secret)],
    );
    return result.rows[0];
  }

  async ready(): Promise<void> {
    await this.pool.query("SELECT id FROM api_keys LIMIT 1");
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
