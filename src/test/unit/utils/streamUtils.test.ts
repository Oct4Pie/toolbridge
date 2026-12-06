import assert from "node:assert/strict";
import { Readable } from "node:stream";

import { streamToString } from "../../../utils/http/streamUtils.js";

describe("read upstream error bodies", () => {
  it("reassembles a short UTF-8 message", async () => {
    const bytes = Buffer.from("Snow 雪");
    assert.equal(
      await streamToString(
        Readable.from([bytes.subarray(0, 6), bytes.subarray(6)]),
      ),
      "Snow 雪",
    );
  });

  it("destroys the source when the error body is oversized", async () => {
    const source = Readable.from([Buffer.alloc(64 * 1024), Buffer.alloc(1)]);
    await assert.rejects(streamToString(source), /too large/);
    assert.equal(source.destroyed, true);
  });

  it("rejects when the connection closes before delivering the error body", async () => {
    const source = new Readable({
      read() {
        this.destroy();
      },
    });
    await assert.rejects(streamToString(source), {
      code: "ERR_STREAM_PREMATURE_CLOSE",
    });
  });
});
