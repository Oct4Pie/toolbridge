import assert from "node:assert/strict";

import {
  refusedKinds,
  type MediaKind,
} from "../../../utils/media/mediaRefusal.js";

const ALL: MediaKind[] = ["image", "audio", "video", "file"];

describe("media refusal", () => {
  const refusals: Array<[number, string, MediaKind[]]> = [
    [400, "m is not a multimodal model", ALL],
    [400, "At most 0 image(s) may be provided in one prompt.", ["image"]],
    [400, "At most 0 audio(s) may be provided in one prompt.", ["audio"]],
    [501, "Unknown part type: file", ["file"]],
    [
      400,
      "Unsupported chat content part type: 'file'. Supported types: audio_url, image_url, text, video_url",
      ["file"],
    ],
    [
      400,
      "Invalid content type. image_url is only supported by certain models.",
      ["image"],
    ],
    [
      422,
      "Failed to deserialize the JSON body into the target type: messages[0]: unknown variant `image_url`, expected `text` at line 1 column 90",
      ["image"],
    ],
    [
      400,
      "data did not match any variant of untagged enum ChatCompletionRequestUserMessageContent at line 1 column 8810",
      ALL,
    ],
    [404, "No endpoints found that support image input", ["image"]],
    [404, "No endpoints found that support input audio", ["audio"]],
    [
      500,
      "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj",
      ["image"],
    ],
    [500, "this model is missing data required for image input", ["image"]],
    [400, "This model does not support image input", ["image"]],
    [400, "m does not support vision", ["image"]],
    [400, "This endpoint only supports text", ALL],
    // Anthropic's OpenAI-compatible endpoint
    [400, "Audio content is not supported", ["audio"]],
    // OpenAI names what the model takes, so everything else was refused.
    [
      400,
      "Invalid 'messages[0]'. Content blocks are expected to be either text or image_url type.",
      ["audio", "video", "file"],
    ],
  ];
  for (const [status, message, kinds] of refusals) {
    it(`${status} ${message.slice(0, 60)} -> ${kinds.join(", ")}`, () => {
      assert.deepEqual(refusedKinds(status, message, "m", ALL), kinds);
    });
  }

  const others: Array<[number | undefined, string | undefined]> = [
    [401, "This model does not support image input"],
    [429, "This model does not support image input"],
    [undefined, undefined],
    [400, "This model's maximum context length is 8192 tokens"],
    [400, "This model does not support tools"],
    [404, "The model m does not exist"],
    // One attachment is at fault; the model may take the next.
    [400, "At most 5 image(s) may be provided in one prompt."],
    [400, "Invalid image: could not decode"],
    [400, "This model does not support image format bmp"],
    [400, "Unsupported content type: image/bmp"],
    [400, "This endpoint does not support image URLs, send base64"],
    [400, "This model does not support images larger than 20 MB"],
  ];
  for (const [status, message] of others) {
    it(`${status} ${message} -> not a refusal`, () => {
      assert.deepEqual(refusedKinds(status, message, "m", ALL), []);
    });
  }

  it("ignores media words in the model's name", () => {
    const model = "llama-3.2-vision";
    assert.deepEqual(
      refusedKinds(400, `${model} is not a multimodal model`, model, ["file"]),
      ["file"],
    );
    assert.deepEqual(
      refusedKinds(400, `Cannot process ${model}`, model, ["image"]),
      [],
    );
  });

  it("ignores the name without its provider, and matches whole names", () => {
    assert.deepEqual(
      refusedKinds(400, "Cannot process a-vision.", "meta/a-vision", ALL),
      [],
    );
    assert.deepEqual(
      refusedKinds(400, "No image: not a multimodal model", "image", ["file"]),
      ["file"],
    );
  });

  it("keeps the kinds a backend says it takes", () => {
    const message =
      "Invalid 'messages[0]'. Content blocks are expected to be either text or image_url type.";
    assert.deepEqual(refusedKinds(400, message, "m", ["image", "audio"]), [
      "audio",
    ]);
    assert.deepEqual(refusedKinds(400, message, "m", ["image"]), []);
  });

  it("reports only kinds that were sent", () => {
    assert.deepEqual(
      refusedKinds(400, "m does not support image input", "m", ["file"]),
      [],
    );
  });
});
