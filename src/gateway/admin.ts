import "dotenv/config";

import { IdentityStore } from "./identity.js";
import { UsageStore } from "./usage.js";

async function migrate(identity: IdentityStore): Promise<void> {
  await identity.migrate();
  const endpoint = process.env["GATEWAY_DYNAMODB_ENDPOINT"];
  if (endpoint) {
    const usage = new UsageStore(
      process.env["GATEWAY_USAGE_TABLE"] ?? "toolbridge-usage",
      30,
      endpoint,
      "us-east-1",
    );
    try {
      await usage.initializeLocal();
    } finally {
      usage.close();
    }
  }
}

function argumentsFor(
  args: string[],
  length: number,
  syntax: string,
): string[] {
  if (args.length !== length || args.some((arg) => !arg)) {
    throw new Error(syntax);
  }
  return args;
}

async function run(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const url = process.env["GATEWAY_DATABASE_URL"];
  if (!url) {
    throw new Error("Set GATEWAY_DATABASE_URL");
  }
  const identity = new IdentityStore(url);
  try {
    switch (command) {
      case "migrate":
        await migrate(identity);
        break;
      case "create-tenant": {
        const name = argumentsFor(args, 1, "create-tenant NAME").join("");
        process.stdout.write(
          JSON.stringify({ id: await identity.createTenant(name) }) + "\n",
        );
        break;
      }
      case "issue-key": {
        const [tenant = "", models = "", rpm, tpm] = argumentsFor(
          args,
          4,
          "issue-key TENANT_ID MODEL[,MODEL] RPM TPM",
        );
        process.stdout.write(
          JSON.stringify(
            await identity.issueKey(
              tenant,
              models.split(","),
              Number(rpm),
              Number(tpm),
            ),
          ) + "\n",
        );
        break;
      }
      case "revoke-key": {
        const id = argumentsFor(args, 1, "revoke-key KEY_ID").join("");
        if (!(await identity.revokeKey(id))) {
          throw new Error("Key does not exist or is already revoked");
        }
        break;
      }
      default:
        throw new Error(
          "Commands: migrate, create-tenant, issue-key, revoke-key",
        );
    }
  } finally {
    await identity.close();
  }
}

run().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : "Admin command failed"}\n`,
  );
  process.exitCode = 1;
});
