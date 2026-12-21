import { expect } from "chai";
import { describe, it } from "mocha";

import { createClientAuth } from "../../../server/clientAuth.js";
import { redactHeaders } from "../../../utils/http/index.js";

import type { NextFunction, Request, Response } from "express";

const KEY = "tb-test-key-0123456789abcdef";

function invoke(
  middleware: ReturnType<typeof createClientAuth>,
  path: string,
  headers: Record<string, string> = {},
): { status?: number; nextCalled: boolean; headers: Record<string, unknown> } {
  const req = {
    path,
    method: "POST",
    ip: "127.0.0.1",
    headers: { ...headers },
  } as unknown as Request;
  const result: {
    status?: number;
    nextCalled: boolean;
    headers: Record<string, unknown>;
  } = {
    nextCalled: false,
    headers: req.headers,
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
  middleware(req, res, (() => {
    result.nextCalled = true;
  }) as NextFunction);
  return result;
}

describe("client auth middleware", () => {
  const auth = createClientAuth([KEY]);

  it("is a no-op when no keys are configured", () => {
    const r = invoke(createClientAuth([]), "/v1/chat/completions", {
      authorization: "Bearer client-backend-key",
    });
    expect(r.nextCalled).to.be.true;
    expect(r.headers["authorization"]).to.equal("Bearer client-backend-key");
  });

  it("rejects requests without a key", () => {
    const r = invoke(auth, "/v1/chat/completions");
    expect(r.status).to.equal(401);
    expect(r.nextCalled).to.be.false;
  });

  it("rejects a wrong key, including a prefix of the right one", () => {
    expect(
      invoke(auth, "/v1/models", { authorization: "Bearer nope" }).status,
    ).to.equal(401);
    expect(
      invoke(auth, "/v1/models", {
        authorization: `Bearer ${KEY.slice(0, -1)}`,
      }).status,
    ).to.equal(401);
  });

  it("accepts Bearer and x-api-key, and strips the credential before forwarding", () => {
    const bearer = invoke(auth, "/v1/chat/completions", {
      authorization: `bearer ${KEY}`,
    });
    expect(bearer.nextCalled).to.be.true;
    expect(bearer.headers["authorization"]).to.be.undefined;

    const apiKey = invoke(auth, "/api/chat", { "x-api-key": KEY });
    expect(apiKey.nextCalled).to.be.true;
    expect(apiKey.headers["x-api-key"]).to.be.undefined;
  });

  it("leaves health probes open", () => {
    expect(invoke(auth, "/healthz").nextCalled).to.be.true;
    expect(invoke(auth, "/readyz").nextCalled).to.be.true;
  });
});

describe("redactHeaders", () => {
  it("hides credentials but keeps the scheme and other headers", () => {
    const out = redactHeaders({
      Authorization: "Bearer sk-or-v1-secret",
      "x-api-key": "secret",
      cookie: "session=abc",
      "content-type": "application/json",
    });
    expect(out["Authorization"]).to.equal("Bearer [REDACTED]");
    expect(out["x-api-key"]).to.equal("[REDACTED]");
    expect(out["cookie"]).to.equal("[REDACTED]");
    expect(out["content-type"]).to.equal("application/json");
    expect(JSON.stringify(out)).to.not.include("secret");
  });
});
