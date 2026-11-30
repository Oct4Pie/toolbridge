import { expect } from "chai";
import { describe, it } from "mocha";

import { rejectUnsafeProxyPath } from "../../../server/genericProxy.js";
import { joinOpenAIApiPath } from "../../../utils/url/index.js";

import type { NextFunction, Request, Response } from "express";

function guard(url: string): { status?: number; nextCalled: boolean } {
  const req = { url, originalUrl: `/v1${url}` } as unknown as Request;
  const result: { status?: number; nextCalled: boolean } = { nextCalled: false };
  const res = {
    status(code: number) { result.status = code; return this; },
    json() { return this; },
  } as unknown as Response;
  rejectUnsafeProxyPath(req, res, (() => { result.nextCalled = true; }) as NextFunction);
  return result;
}

describe("generic /v1 proxy path guard", () => {
  for (const url of ["/embeddings", "/models/gpt-4o", "/files?purpose=..x", "/a.b/c..d"]) {
    it(`allows ${url}`, () => {
      expect(guard(url).nextCalled).to.be.true;
    });
  }

  for (const url of ["/../admin", "/models/../../x", "/%2e%2e/x", "/%2E./x", "/./embeddings", "/x/.."]) {
    it(`rejects ${url}`, () => {
      const r = guard(url);
      expect(r.nextCalled).to.be.false;
      expect(r.status).to.equal(400);
    });
  }
});

describe("joinOpenAIApiPath", () => {
  const cases: Array<[string, string]> = [
    ["https://openrouter.ai/api", "https://openrouter.ai/api/v1/models"],
    ["https://openrouter.ai/api/v1", "https://openrouter.ai/api/v1/models"],
    ["https://openrouter.ai/api/v1/", "https://openrouter.ai/api/v1/models"],
    ["https://api.example.com/v1/chat/completions", "https://api.example.com/v1/models"],
  ];
  for (const [base, expected] of cases) {
    it(`resolves /models against ${base}`, () => {
      expect(joinOpenAIApiPath(base, "/models")).to.equal(expected);
    });
  }
});
