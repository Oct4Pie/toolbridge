import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";

import { configService } from "../../../services/configService.js";
import { ModelServiceImpl } from "../../../services/model/index.js";

import type { ModelFetcher } from "../../../services/model/ModelFetcher.js";

describe("The model lists ToolBridge keeps", () => {
  const { getBackendApiKey, getBackendMode } = configService;
  let asked: (string | undefined)[];
  let service: ModelServiceImpl;

  beforeEach(() => {
    asked = [];
    configService.getBackendMode = () => "openai";
    service = new ModelServiceImpl({
      fetchOpenAIModels: async (authHeader?: string) => {
        asked.push(authHeader);
        return [];
      },
    } as unknown as ModelFetcher);
  });

  afterEach(() => {
    configService.getBackendApiKey = getBackendApiKey;
    configService.getBackendMode = getBackendMode;
  });

  async function ask(...keys: number[]): Promise<void> {
    for (const key of keys) {
      await service.getUniversalModels(`Bearer client-${key}`);
    }
  }

  const range = (length: number): number[] => [...Array(length).keys()];

  it("is one list for all clients if they share the server's key", async () => {
    configService.getBackendApiKey = () => "server-key";
    await ask(...range(20));
    await service.getUniversalModels();
    expect(asked).to.have.length(1);
  });

  it("is a list for each client if each has its own key", async () => {
    configService.getBackendApiKey = () => "";
    await ask(1, 2, 1, 2);
    expect(asked).to.deep.equal(["Bearer client-1", "Bearer client-2"]);
  });

  it("drops the oldest lists", async () => {
    configService.getBackendApiKey = () => "";
    await ask(...range(101));
    expect(asked).to.have.length(101);
    await ask(100, 1);
    expect(asked, "the newest 100 are kept").to.have.length(101);
    await ask(0);
    expect(asked, "the oldest is not").to.have.length(102);
  });
});
