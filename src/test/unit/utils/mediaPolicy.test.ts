import assert from "node:assert/strict";

import axios, { AxiosError, AxiosHeaders } from "axios";

import chatCompletionsHandler from "../../../handlers/chatHandler.js";
import { logger } from "../../../logging/index.js";
import { backendService } from "../../../services/backendService.js";
import { configService } from "../../../services/index.js";
import { forgetRefusedMedia } from "../../../utils/media/mediaPolicy.js";

interface Part {
  type: string;
  text?: string;
}
interface Message {
  role: string;
  content: string | Part[];
  images?: string[];
}
type Reply = { status: number; message: string } | "ok";

const TEXT = { type: "text", text: "Look" };
const IMAGE = {
  type: "image_url",
  image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
};
const FILE = { type: "file", file: { filename: "a.pdf", file_data: "x" } };
const AUDIO = {
  type: "input_audio",
  input_audio: { data: "x", format: "wav" },
};
const NO_IMAGES = { status: 400, message: "m is not a multimodal model" };

const user = (...content: unknown[]): Record<string, unknown> => ({
  role: "user",
  content,
});

const originals = {
  adapter: axios.defaults.adapter,
  getMediaPolicy: configService.getMediaPolicy,
  getBackendMode: configService.getBackendMode,
  warn: logger.warn,
};

let sent: Message[][];
let warnings: string[];

/** The backend answers each request with whatever `answer` says. */
function backend(answer: (messages: Message[]) => Reply): void {
  axios.defaults.adapter = async (config) => {
    const { messages } = JSON.parse(String(config.data)) as {
      messages: Message[];
    };
    sent.push(messages);
    const reply = answer(messages);
    const response = {
      status: reply === "ok" ? 200 : reply.status,
      statusText: "",
      headers: new AxiosHeaders(),
      config,
      data:
        reply === "ok"
          ? {
              choices: [{ message: { role: "assistant", content: "ok" } }],
              message: { role: "assistant", content: "ok" },
              done: true,
            }
          : { error: { message: reply.message } },
    };
    if (reply === "ok") {
      return response;
    }
    throw new AxiosError("failed", "ERR", config, {}, response);
  };
}

const ask = (messages: unknown[], model = "m"): Promise<unknown> =>
  backendService.sendRequest({ model, messages }, false, "openai", "openai");

const carries = (messages: Message[], type: string): boolean =>
  messages.some(
    ({ content }) =>
      Array.isArray(content) && content.some((part) => part.type === type),
  );

const refuseImages = (messages: Message[]): Reply =>
  carries(messages, "image_url") ? NO_IMAGES : "ok";

function setUp(): void {
  sent = [];
  warnings = [];
  forgetRefusedMedia();
  configService.getMediaPolicy = () => "strip";
  logger.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
}

function restore(): void {
  configService.getMediaPolicy = originals.getMediaPolicy;
  configService.getBackendMode = originals.getBackendMode;
  logger.warn = originals.warn;
  if (originals.adapter) {
    axios.defaults.adapter = originals.adapter;
  } else {
    delete axios.defaults.adapter;
  }
  forgetRefusedMedia();
}

describe("media.policy", () => {
  beforeEach(setUp);
  afterEach(restore);

  it('"pass", the default, returns the refusal', async () => {
    assert.equal(originals.getMediaPolicy.call(configService), "pass");
    configService.getMediaPolicy = () => "pass";
    backend(refuseImages);
    await assert.rejects(ask([user(TEXT, IMAGE)]), /not a multimodal model/);
    assert.equal(sent.length, 1);
  });

  it("retries a refused image as a note, and remembers for the next turn", async () => {
    backend(refuseImages);
    const history = [user(TEXT, IMAGE)];
    await ask(history);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1]?.[0]?.content, [
      TEXT,
      { type: "text", text: "[1 image omitted: m does not accept images]" },
    ]);
    assert.deepEqual(
      history,
      [user(TEXT, IMAGE)],
      "client's body is unchanged",
    );

    await ask([...history, { role: "user", content: "Go on" }]);
    assert.equal(sent.length, 3, "no failed request on the next turn");
    assert.equal(carries(sent[2] ?? [], "image_url"), false);
    assert.equal(warnings.filter((line) => line.includes("[MEDIA]")).length, 1);
  });

  it("remembers per model and kind", async () => {
    backend(refuseImages);
    await ask([user(IMAGE)]);
    sent = [];
    await ask([user(FILE)]);
    assert.equal(carries(sent[0] ?? [], "file"), true);
    await ask([user(IMAGE)], "other");
    assert.equal(carries(sent[1] ?? [], "image_url"), true);
  });

  it("removes only the refused kind, then the next one if that is refused too", async () => {
    backend((messages) =>
      carries(messages, "file")
        ? { status: 400, message: "Unknown part type: file" }
        : refuseImages(messages),
    );
    await ask([user(IMAGE, IMAGE, FILE)]);
    assert.equal(sent.length, 3);
    assert.equal(carries(sent[1] ?? [], "image_url"), true);
    assert.deepEqual(sent[2]?.[0]?.content, [
      {
        type: "text",
        text: "[2 images and 1 file omitted: m does not accept images or files]",
      },
    ]);
  });

  it("removes only the audio when the backend says it takes images", async () => {
    backend((messages) =>
      carries(messages, "input_audio")
        ? {
            status: 400,
            message:
              "Invalid 'messages[0]'. Content blocks are expected to be either text or image_url type.",
          }
        : "ok",
    );
    await ask([user(TEXT, IMAGE, AUDIO)]);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1]?.[0]?.content, [
      TEXT,
      IMAGE,
      { type: "text", text: "[1 audio clip omitted: m does not accept audio]" },
    ]);
  });

  it("does not remember when the retry fails as well", async () => {
    backend(() => NO_IMAGES);
    await assert.rejects(ask([user(IMAGE)]), /not a multimodal model/);
    assert.equal(sent.length, 2);
    sent = [];
    backend(() => "ok");
    await ask([user(IMAGE)]);
    assert.equal(carries(sent[0] ?? [], "image_url"), true);
  });

  it("does not retry other errors, or a request without attachments", async () => {
    backend(() => ({ status: 400, message: "maximum context length" }));
    await assert.rejects(ask([user(IMAGE)]));
    backend(() => NO_IMAGES);
    await assert.rejects(ask([user(TEXT)]));
    assert.equal(sent.length, 2);
  });
});

describe('media.policy "pass" with images from tools', () => {
  beforeEach(() => {
    setUp();
    configService.getMediaPolicy = () => "pass";
    backend(refuseImages);
  });
  afterEach(restore);

  const MARK = { type: "text", text: "[attachment 1, from a tool result]" };
  const NOTE = {
    type: "text",
    text: "[1 image omitted: m does not accept images]",
  };

  it("sends a note if the model refuses them", async () => {
    await ask([user(MARK, IMAGE, TEXT)]);
    assert.deepEqual(sent.at(-1), [user(MARK, NOTE, TEXT)]);
    await ask([user(MARK, IMAGE, TEXT)]);
    assert.equal(sent.length, 3);
  });

  it("does the same for those in the result itself", async () => {
    const result = { role: "tool", tool_call_id: "a" };
    await ask([{ ...result, content: [IMAGE] }]);
    assert.deepEqual(sent.at(-1), [{ ...result, content: [NOTE] }]);
  });

  it("still returns the error for an image of the user", async () => {
    await assert.rejects(ask([user(MARK, IMAGE, TEXT, IMAGE)]));
    await assert.rejects(ask([user(MARK, IMAGE), user(IMAGE)]));
    assert.equal(sent.length, 2);
  });
});

describe("media.policy with an Ollama backend", () => {
  beforeEach(setUp);
  afterEach(restore);

  /** Posts an OpenAI chat request to the handler; returns what Ollama got. */
  async function chat(...content: unknown[]): Promise<Message | undefined> {
    configService.getBackendMode = () => "ollama";
    const res = {
      locals: {},
      headersSent: false,
      setHeader: () => res,
      status: () => res,
      json: () => res,
      once: () => res,
    };
    await chatCompletionsHandler(
      {
        body: { model: "m", messages: [user(...content)] },
        headers: {},
        url: "/v1/chat/completions",
        path: "/v1/chat/completions",
      } as unknown as Parameters<typeof chatCompletionsHandler>[0],
      res as unknown as Parameters<typeof chatCompletionsHandler>[1],
    );
    return sent.at(-1)?.[0];
  }

  it("leaves a note for audio and files Ollama has no field for", async () => {
    backend(() => "ok");
    const message = await chat(TEXT, AUDIO, FILE, IMAGE);
    assert.equal(
      message?.content,
      "Look\n[1 audio clip and 1 file omitted: m does not accept audio or files]",
    );
    assert.equal(message.images?.length, 1);
  });

  it("retries refused images as a note", async () => {
    backend(([message]) =>
      message?.images
        ? { status: 400, message: "m does not support vision" }
        : "ok",
    );
    const message = await chat(TEXT, IMAGE);
    assert.equal(sent.length, 2);
    assert.deepEqual(message, {
      role: "user",
      content: "Look\n\n[1 image omitted: m does not accept images]",
    });
  });

  it('"pass" changes nothing', async () => {
    configService.getMediaPolicy = () => "pass";
    backend(() => "ok");
    assert.deepEqual(await chat(TEXT, AUDIO), {
      role: "user",
      content: "Look",
    });
  });
});
