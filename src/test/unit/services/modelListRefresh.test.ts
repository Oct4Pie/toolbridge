import assert from "node:assert/strict";

import { ModelServiceImpl } from "../../../services/model/index.js";

import type { ModelFetcher } from "../../../services/model/ModelFetcher.js";

const MINUTE = 60_000;

describe("model list refresh", () => {
  const realNow = Date.now;
  let now: number;
  let fetches: number;
  let backend: () => string[];
  let service: ModelServiceImpl;

  const listed = async (): Promise<string[]> =>
    (await service.getUniversalModels()).map(({ id }) => id);

  beforeEach(() => {
    now = 1_000_000;
    fetches = 0;
    Date.now = () => now;
    const fetch = async (): Promise<unknown> => {
      fetches++;
      return backend().map((id) => ({ id }));
    };
    service = new ModelServiceImpl({
      fetchOpenAIModels: fetch,
      fetchOllamaModels: fetch,
    } as unknown as ModelFetcher);
  });

  afterEach(() => {
    Date.now = realNow;
  });

  it("picks up the backend's new list after five minutes", async () => {
    backend = () => ["a", "b"];
    assert.deepEqual(await listed(), ["a", "b"]);

    backend = () => ["a", "c"];
    now += 4 * MINUTE;
    assert.deepEqual(await listed(), ["a", "b"]);
    assert.equal(fetches, 1, "still cached");

    now += 2 * MINUTE;
    assert.deepEqual(await listed(), ["a", "c"]);
    assert.equal(fetches, 2);
  });

  it("keeps the previous list while the backend is down", async () => {
    backend = () => ["a"];
    await listed();

    backend = () => {
      throw new Error("down");
    };
    now += 6 * MINUTE;
    assert.deepEqual(await listed(), ["a"]);
    assert.deepEqual(await listed(), ["a"]);
    assert.equal(fetches, 2, "does not ask on every request");

    backend = () => ["b"];
    now += 6 * MINUTE;
    assert.deepEqual(await listed(), ["b"]);
  });

  it("asks once when several requests need a refresh", async () => {
    backend = () => ["a"];
    await listed();
    now += 6 * MINUTE;
    await Promise.all([listed(), listed(), listed()]);
    assert.equal(fetches, 2);
  });

  it("still fails when there is no list yet", async () => {
    backend = () => {
      throw new Error("down");
    };
    await assert.rejects(listed(), /down/);
  });
});
