import axios, { AxiosHeaders, type InternalAxiosRequestConfig } from "axios";
import { expect } from "chai";
import { describe, it } from "mocha";

import { configService } from "../../../services/configService.js";
import { ModelFetcher } from "../../../services/model/ModelFetcher.js";

async function fetchModelsFrom(url: string): Promise<{
  ids: string[];
  config: InternalAxiosRequestConfig;
}> {
  const adapter = axios.defaults.adapter;
  const getBackendUrl = configService.getBackendUrl.bind(configService);
  let seen: InternalAxiosRequestConfig | undefined;
  try {
    configService.getBackendUrl = () => url;
    axios.defaults.adapter = async (config) => {
      seen = config;
      return {
        config,
        data: { data: [{ type: "model", id: "claude-haiku-5-5" }] },
        headers: new AxiosHeaders(),
        status: 200,
        statusText: "OK",
      };
    };
    const models = await new ModelFetcher().fetchOpenAIModels("Bearer k");
    return { ids: models.map((m) => m.id), config: seen! };
  } finally {
    if (adapter) {
      axios.defaults.adapter = adapter;
    } else {
      delete axios.defaults.adapter;
    }
    configService.getBackendUrl = getBackendUrl;
  }
}

describe("model list from an Anthropic backend", () => {
  it("sends anthropic-version and asks for every model", async () => {
    const { ids, config } = await fetchModelsFrom(
      "https://api.anthropic.com/v1",
    );
    expect(ids).to.deep.equal(["claude-haiku-5-5"]);
    expect(config.headers["anthropic-version"]).to.equal("2023-06-01");
    expect(config.params).to.deep.equal({ limit: 1000 });
  });

  it("leaves other backends alone", async () => {
    const { config } = await fetchModelsFrom("https://api.example.com/v1");
    expect(config.headers["anthropic-version"]).to.equal(undefined);
    expect(config.params).to.equal(undefined);
  });
});
