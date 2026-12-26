import assert from "node:assert/strict";
import { mock } from "node:test";

import {
  trackedStream,
  type TokenUsage,
} from "../../gateway/providerStream.js";

import type {
  ProviderFormat,
  ProviderSettings,
} from "../../gateway/settings.js";

const providerFor = (format: ProviderFormat): ProviderSettings => ({
  id: "test",
  url: "http://127.0.0.1",
  format,
  timeoutMs: 1000,
  streamIdleMs: 1000,
  streamUsage: false,
  extraFields: [],
  retries: 0,
});

function observe(format: ProviderFormat, chunks: Uint8Array[]) {
  const controller = new AbortController();
  const output: Uint8Array[] = [];
  const statuses: number[] = [];
  const providerFailures: boolean[] = [];
  const usages: TokenUsage[] = [];
  let failed = false;
  const source = new ReadableStream<Uint8Array>({
    start(stream) {
      for (const chunk of chunks) stream.enqueue(chunk);
      stream.close();
    },
  });
  const consume = async () => {
    for await (const bytes of trackedStream(source, providerFor(format), {
      controller,
      call: {
        signal: new AbortController().signal,
        receivedUsage: (usage) => usages.push(usage),
        streamFailed: () => {
          failed = true;
        },
      },
      finish: (status, providerFailed = false) => {
        statuses.push(status);
        providerFailures.push(providerFailed);
      },
      answering: () => undefined,
    }))
      output.push(bytes);
  };
  return {
    consume,
    usages,
    statuses,
    providerFailures,
    output,
    get failed() {
      return failed;
    },
  };
}

const streams = {
  openai: [
    ": keepalive\r\n\r\n",
    'data: {"usage":\r\ndata: {"prompt_tokens":7},"choices":[{"delta":{"content":"雪🌊"}}]}\r\n\r\n',
    'data:{"usage":{"prompt_tokens":-1,"completion_tokens":0}}\r\n\r\n',
    "data: [DONE]\r\n\r\n",
  ],
  ollama: [
    '{"message":{"content":"雪🌊"},"prompt_eval_count":7,"done":false}\r\n',
    '{"prompt_eval_count":"99","eval_count":0,"done":true}',
  ],
} as const;

describe("provider stream observation", () => {
  for (const format of ["openai", "ollama"] as const) {
    it(`preserves content, completion and partial usage at every ${format} split point`, async () => {
      const input = Buffer.from(streams[format].join(""));
      const partitions = Array.from({ length: input.length - 1 }, (_, i) => [
        input.subarray(0, i + 1),
        input.subarray(i + 1),
      ]);
      partitions.push(
        [input],
        Array.from(input, (byte) => Buffer.from([byte])),
      );
      const expected =
        format === "openai"
          ? 'data: {"usage":{"prompt_tokens":7},"choices":[{"delta":{"content":"雪🌊"}}]}\n\n' +
            'data: {"usage":{"prompt_tokens":-1,"completion_tokens":0}}\n\ndata: [DONE]\n\n'
          : streams.ollama.join("").replaceAll("\r\n", "\n") + "\n";
      for (const [index, chunks] of partitions.entries()) {
        const observed = observe(format, chunks);
        await observed.consume();
        assert.equal(
          Buffer.concat(observed.output).toString(),
          expected,
          `partition ${index}`,
        );
        assert.deepEqual(
          observed.usages.at(-1),
          { promptTokens: 7, completionTokens: 0 },
          `partition ${index}`,
        );
        assert.deepEqual(
          [...new Set(observed.statuses)],
          [200],
          `partition ${index}`,
        );
        assert.equal(observed.failed, false, `partition ${index}`);
      }
    });
  }

  it("counts bytes even for upstream comments and stops at the total stream cap", async () => {
    const keepalive = Buffer.from(":" + " ".repeat(512 * 1024 - 3) + "\n\n");
    const done = Buffer.from("data: [DONE]\n\n");
    const observed = observe("openai", [
      ...Array<Buffer>(128).fill(keepalive),
      done,
    ]);
    await assert.rejects(
      observed.consume(),
      /Provider stream ended before completion/,
    );
    assert.deepEqual(observed.output, []);
    assert.deepEqual(observed.statuses, [502]);
    assert.deepEqual(observed.providerFailures, [true]);
  });

  it("doesn't blame the provider for an answer that is too long", async () => {
    const chunk = Buffer.from(
      `data: {"choices":[],"text":"${"a".repeat(512 * 1024)}"}\n\n`,
    );
    const observed = observe("openai", Array<Buffer>(128).fill(chunk));
    await assert.rejects(
      observed.consume(),
      /Provider stream ended before completion/,
    );
    assert.equal(observed.failed, true);
    assert.deepEqual(observed.statuses, [502]);
    assert.deepEqual(observed.providerFailures, [false]);
  });

  it("ends an active stream at the absolute lifetime even while it receives data", async () => {
    const controller = new AbortController();
    const statuses: unknown[][] = [];
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const body = new ReadableStream<Uint8Array>(
        {
          start(source) {
            controller.signal.addEventListener(
              "abort",
              () => source.error(new Error("aborted")),
              { once: true },
            );
          },
          pull(source) {
            mock.timers.tick(900);
            if (!controller.signal.aborted) {
              source.enqueue(Buffer.from('data: {"choices":[]}\n\n'));
            }
          },
        },
        { highWaterMark: 0 },
      );
      const chunks = trackedStream(body, providerFor("openai"), {
        controller,
        call: {
          signal: new AbortController().signal,
          receivedUsage: () => undefined,
          streamFailed: () => undefined,
        },
        finish: (...status) => statuses.push(status),
        answering: () => undefined,
      });
      let count = 0;
      await assert.rejects(async () => {
        for await (const _ of chunks) {
          count++;
        }
      }, /Provider stream ended before completion/);
      assert.equal(count, Math.floor(600_000 / 900));
      assert.deepEqual(statuses, [[502, false]]);
    } finally {
      mock.timers.reset();
    }
  });

  it("withholds an unterminated SSE terminal event", async () => {
    const observed = observe("openai", [Buffer.from("data: [DONE]\n")]);
    await assert.rejects(
      observed.consume(),
      /Provider stream ended before completion/,
    );
    assert.deepEqual(observed.output, []);
    assert.deepEqual([...new Set(observed.statuses)], [502]);
  });

  it("keeps observed usage but fails a committed stream on an upstream error event", async () => {
    const first = Buffer.from('data: {"usage":{"prompt_tokens":7}}\n\n');
    const error = Buffer.from(
      'data: {"error":{"message":"provider detail"}}\n\ndata: [DONE]\n\n',
    );
    const observed = observe("openai", [Buffer.concat([first, error])]);
    await assert.rejects(
      observed.consume(),
      /^Error: Provider stream ended before completion$/,
    );
    assert.deepEqual(Buffer.concat(observed.output), first);
    assert.deepEqual(observed.usages.at(-1), {
      promptTokens: 7,
      completionTokens: null,
    });
    assert.deepEqual([...new Set(observed.statuses)], [502]);
    assert.deepEqual(observed.providerFailures, [true]);
    assert.equal(observed.failed, true);
  });
});
