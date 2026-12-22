import axios, { AxiosHeaders } from "axios";
import { expect } from "chai";
import { describe, it } from "mocha";

import { configService } from "../../../services/configService.js";
import { ModelFetcher } from "../../../services/model/ModelFetcher.js";

async function sentAuthorization(serverKey: string): Promise<unknown> {
  const adapter = axios.defaults.adapter;
  const getBackendApiKey = configService.getBackendApiKey.bind(configService);
  let sent: unknown;
  try {
    configService.getBackendApiKey = () => serverKey;
    axios.defaults.adapter = async (config) => {
      sent = config.headers["Authorization"];
      return {
        config,
        data: { data: [] },
        headers: new AxiosHeaders(),
        status: 200,
        statusText: "OK",
      };
    };
    await new ModelFetcher().fetchOpenAIModels("Bearer client-key");
    return sent;
  } finally {
    if (adapter) {
      axios.defaults.adapter = adapter;
    } else {
      delete axios.defaults.adapter;
    }
    configService.getBackendApiKey = getBackendApiKey;
  }
}

describe("model list key", () => {
  it("prefers the server's key over the client's", async () => {
    expect(await sentAuthorization("server-key")).to.equal("Bearer server-key");
  });

  it("falls back to the client's key", async () => {
    expect(await sentAuthorization("")).to.equal("Bearer client-key");
  });
});
