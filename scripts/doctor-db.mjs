import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { parseReport } from "../dist/src/doctor/report.js";
import { connect, save } from "../dist/src/doctor/store.js";

const [, , command, argument] = process.argv;
if (!["migrate", "seed", "pending", "approve", "reject"].includes(command)) {
  throw new Error(
    "Usage: node scripts/doctor-db.mjs migrate | seed [directory] | pending | approve ID | reject ID",
  );
}
if (!process.env.DATABASE_URL_UNPOOLED) {
  throw new Error("Set DATABASE_URL_UNPOOLED.");
}
const db = connect(process.env.DATABASE_URL_UNPOOLED);
await db.connect();
try {
  if (command === "migrate") {
    await db.query("BEGIN");
    try {
      await db.query("SELECT pg_advisory_xact_lock(1679804309)");
      await db.query(
        "CREATE TABLE IF NOT EXISTS doctor_migrations (name text PRIMARY KEY)",
      );
      for (const file of (await readdir("migrations"))
        .filter((name) => /^\d+_.+\.sql$/.test(name))
        .sort()) {
        const applied = await db.query(
          "SELECT 1 FROM doctor_migrations WHERE name = $1",
          [file],
        );
        if (applied.rowCount) {
          continue;
        }
        await db.query(await readFile(resolve("migrations", file), "utf8"));
        await db.query("INSERT INTO doctor_migrations VALUES ($1)", [file]);
      }
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
  } else if (command === "seed") {
    const dir = argument ?? "data/doctor";
    const files = (await readdir(dir)).filter((name) => name.endsWith(".json"));
    await db.query("BEGIN");
    try {
      for (const file of files) {
        const report = parseReport(
          JSON.parse(await readFile(resolve(dir, file), "utf8")),
        );
        await save(db, report, null);
      }
      await db.query("COMMIT");
      console.log(`Loaded ${files.length} reference reports.`);
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
  } else if (command === "pending") {
    const result = await db.query(
      "SELECT id, submitter, received_at, report FROM doctor_runs WHERE state = 'pending' ORDER BY received_at LIMIT 25",
    );
    console.log(JSON.stringify(result.rows, null, 2));
  } else {
    if (!/^[a-f0-9]{64}$/.test(argument ?? "")) {
      throw new Error("Provide a submission ID.");
    }
    const updated = await db.query(
      "UPDATE doctor_runs SET state = $2 WHERE id = $1 AND state = 'pending'",
      [argument, command === "approve" ? "approved" : "rejected"],
    );
    if (!updated.rowCount) {
      throw new Error("No pending submission with that ID.");
    }
  }
} finally {
  await db.end();
}
