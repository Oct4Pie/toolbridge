import { AxiosError, AxiosHeaders } from "axios";
import { expect } from "chai";
import { describe, it } from "mocha";

import {
  describeError,
  upstreamErrorMessage,
} from "../../../utils/http/errorResponseHandler.js";

const KEY = "sk-or-v1-secretsecretsecret";

describe("error descriptions", () => {
  it("never includes request headers of axios errors", () => {
    const config = {
      method: "post",
      url: "https://openrouter.ai/api/v1/chat/completions",
      headers: new AxiosHeaders({ Authorization: `Bearer ${KEY}` }),
    };
    const err = new AxiosError(
      "timeout of 1000ms exceeded",
      "ECONNABORTED",
      config,
      { _header: `Authorization: Bearer ${KEY}` },
    );
    const text = describeError(err);
    expect(text).to.include("ECONNABORTED");
    expect(text).to.include("timeout");
    expect(text).to.not.include(KEY);
  });

  it("extracts the message from a JSON error body", () => {
    const body = JSON.stringify({
      error: { message: "Provider returned error", code: 503 },
      user_id: "user_123",
    });
    expect(upstreamErrorMessage(body)).to.equal("Provider returned error");
  });

  it("truncates long non-JSON bodies", () => {
    const msg = upstreamErrorMessage(`<html>${"x".repeat(1000)}</html>`);
    expect(msg.length).to.be.at.most(303);
  });

  it("handles empty bodies", () => {
    expect(upstreamErrorMessage("")).to.equal("no error message");
  });
});
