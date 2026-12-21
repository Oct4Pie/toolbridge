import { expect } from "chai";
import { describe, it } from "mocha";

import { restrictProxyRoutes } from "../../../server/genericProxy.js";
import { joinOpenAIApiPath } from "../../../utils/url/index.js";

import type { NextFunction, Request, Response } from "express";

function guard(
  method: string,
  url: string,
): { status?: number; nextCalled: boolean } {
  const path = url.split("?")[0] ?? url;
  const req = {
    method,
    url,
    path,
    originalUrl: `/v1${url}`,
  } as unknown as Request;
  const result: { status?: number; nextCalled: boolean } = {
    nextCalled: false,
  };
  const res = {
    status(code: number) {
      result.status = code;
      return this;
    },
    json() {
      return this;
    },
  } as unknown as Response;
  restrictProxyRoutes(req, res, (() => {
    result.nextCalled = true;
  }) as NextFunction);
  return result;
}

describe("generic /v1 proxy route allowlist", () => {
  for (const [method, url] of [
    ["POST", "/embeddings"],
    ["POST", "/completions"],
    ["POST", "/moderations?x=1"],
  ] as const) {
    it(`allows ${method} ${url}`, () => {
      expect(guard(method, url).nextCalled).to.be.true;
    });
  }

  for (const [method, url] of [
    ["GET", "/key"],
    ["DELETE", "/files/abc"],
    ["GET", "/embeddings"],
    ["POST", "//chat/completions"],
    ["POST", "/../admin"],
    ["POST", "/%2e%2e/x"],
    ["POST", "/embeddings/"],
  ] as const) {
    it(`blocks ${method} ${url}`, () => {
      const r = guard(method, url);
      expect(r.nextCalled).to.be.false;
      expect(r.status).to.equal(404);
    });
  }
});

describe("joinOpenAIApiPath", () => {
  const cases: Array<[string, string]> = [
    ["https://openrouter.ai/api", "https://openrouter.ai/api/v1/models"],
    ["https://openrouter.ai/api/v1", "https://openrouter.ai/api/v1/models"],
    ["https://openrouter.ai/api/v1/", "https://openrouter.ai/api/v1/models"],
    [
      "https://api.example.com/v1/chat/completions",
      "https://api.example.com/v1/models",
    ],
  ];
  for (const [base, expected] of cases) {
    it(`resolves /models against ${base}`, () => {
      expect(joinOpenAIApiPath(base, "/models")).to.equal(expected);
    });
  }
});
