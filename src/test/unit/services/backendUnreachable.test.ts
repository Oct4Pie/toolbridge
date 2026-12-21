import assert from "node:assert/strict";

import axios, { AxiosError } from "axios";

import { logger } from "../../../logging/index.js";
import { backendService } from "../../../services/backendService.js";

/** Sends one chat request that fails before any response, as a TLS or connect error does. */
async function unreachable(
  code: string,
  message: string,
): Promise<{ error: Error; logged: string }> {
  const adapter = axios.defaults.adapter;
  const logError = logger.error;
  const logged: string[] = [];
  try {
    logger.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    axios.defaults.adapter = async (config) => {
      throw new AxiosError(message, code, config, {});
    };
    await backendService.sendRequest(
      { model: "m", messages: [] },
      false,
      "openai",
      "openai",
    );
  } catch (error: unknown) {
    return { error: error as Error, logged: logged.join("\n") };
  } finally {
    logger.error = logError;
    if (adapter) {
      axios.defaults.adapter = adapter;
    } else {
      delete axios.defaults.adapter;
    }
  }
  throw new Error("sendRequest did not fail");
}

describe("legacy backend unreachable", () => {
  it("tells the client a certificate was refused", async () => {
    const { error, logged } = await unreachable(
      "DEPTH_ZERO_SELF_SIGNED_CERT",
      "self-signed certificate",
    );
    assert.match(
      error.message,
      /No response received from the backend \(DEPTH_ZERO_SELF_SIGNED_CERT\)\./,
    );
    assert.match(logged, /NODE_EXTRA_CA_CERTS/);
  });

  it("gives the code, not the backend address, for a refused connection", async () => {
    const { error, logged } = await unreachable(
      "ECONNREFUSED",
      "connect ECONNREFUSED 10.1.2.3:8443",
    );
    assert.match(error.message, /\(ECONNREFUSED\)\.$/);
    assert.doesNotMatch(error.message, /10\.1\.2\.3/);
    assert.doesNotMatch(logged, /NODE_EXTRA_CA_CERTS/);
  });
});
