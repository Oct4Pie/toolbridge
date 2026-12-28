import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";

import axios, { AxiosHeaders } from "axios";
import express from "express";
import { after, before, describe, it } from "mocha";

import ollamaShowHandler from "../../../handlers/ollamaShowHandler.js";
import { findToolCalls } from "../../../parsers/callDetector.js";
import { configService } from "../../../services/index.js";

import type { AddressInfo } from "node:net";

describe("/api/show with an Ollama backend", () => {
  const adapter = axios.defaults.adapter;
  let server: Server;
  let info: object = {};

  before(async () => {
    configService.getBackendMode = () => "ollama";
    axios.defaults.adapter = async (config) => ({
      config,
      data: info,
      headers: new AxiosHeaders(),
      status: 200,
      statusText: "OK",
    });
    const app = express().use(express.json());
    app.post("/api/show", ollamaShowHandler);
    server = createServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
  });

  after(() => {
    Reflect.deleteProperty(configService, "getBackendMode");
    if (adapter) {
      axios.defaults.adapter = adapter;
    }
    server.close();
    server.closeAllConnections();
  });

  async function show(backendInfo: object): Promise<Record<string, any>> {
    info = backendInfo;
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m" }),
    });
    assert.equal(response.status, 200);
    return (await response.json()) as Record<string, any>;
  }

  it("adds tools to a template without them, in a format that ToolBridge reads", async () => {
    const { template, modelfile, capabilities } = await show({
      template: "{{ .Prompt }}",
      modelfile: "FROM m",
      capabilities: ["vision"],
    });
    assert.ok(template.endsWith("{{ .Prompt }}"));
    assert.deepEqual(findToolCalls(template, ["tool_name"]).calls, [
      { name: "tool_name", arguments: { param: "value" } },
    ]);
    assert.match(modelfile, /^# ToolBridge: .*\nFROM m$/);
    assert.ok(
      capabilities.includes("vision") && capabilities.includes("tools"),
    );
  });

  it("leaves a template that has tools as it is", async () => {
    const template = "{{- if .Tools }}{{ .Tools }}{{- end }}{{ .Prompt }}";
    assert.equal((await show({ template }))["template"], template);
  });
});
