import assert from "assert";

import { before, describe, it } from "mocha";

import { CallDetector } from "../../parsers/callDetector.js";
import { firstCall } from "../utils/toolCalls.js";

import type { ExtractedToolCall } from "../../types/index.js";

const htmlToolContent: string = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <!-- Comments with < and > characters -->
    <script>
        if (x < 10 && y > 5) {
            console.log("This would break XML validation");
        }
    </script>
    <style>
        body > div {
            color: red;
        }
    </style>
</head>
<body>
    <img src="image.jpg">
    <br>
    <input type="text">
</body>
</html>`;

function createOpenAIDeltaChunk(content: string): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-123",
    object: "chat.completion.chunk",
    created: Date.now(),
    model: "gpt-4",
    choices: [
      {
        index: 0,
        delta: { content },
        finish_reason: null,
      },
    ],
  })}\n\n`;
}

describe("HTML in Tool Parameters Tests", function () {
  const chunks: string[] = [];

  before(function () {
    chunks.push(createOpenAIDeltaChunk("<insert_edit_into_file>\n"));
    chunks.push(
      createOpenAIDeltaChunk(
        "  <explanation>Add HTML content to the file</explanation>\n",
      ),
    );
    chunks.push(
      createOpenAIDeltaChunk("  <filePath>/path/to/file.html</filePath>\n"),
    );
    chunks.push(createOpenAIDeltaChunk("  <code>"));

    const chunkSize = 50;
    for (let i = 0; i < htmlToolContent.length; i += chunkSize) {
      const contentPiece = htmlToolContent.substring(
        i,
        Math.min(i + chunkSize, htmlToolContent.length),
      );
      chunks.push(createOpenAIDeltaChunk(contentPiece));
    }

    chunks.push(createOpenAIDeltaChunk("</code>\n"));
    chunks.push(createOpenAIDeltaChunk("</insert_edit_into_file>"));

    chunks.push("data: [DONE]\n\n");
  });

  describe("XML Parser with HTML in tool", function () {
    it("parse XML with HTML content", function () {
      let completeXml = "<insert_edit_into_file>\n";
      completeXml +=
        "  <explanation>Add HTML content to the file</explanation>\n";
      completeXml += "  <filePath>/path/to/file.html</filePath>\n";
      completeXml += "  <code>" + htmlToolContent + "</code>\n";
      completeXml += "</insert_edit_into_file>";

      const knownToolNames: string[] = ["insert_edit_into_file"];
      const result: ExtractedToolCall | null = firstCall(
        completeXml,
        knownToolNames,
      );

      assert.ok(result, "Result should not be null");
      assert.strictEqual(
        result.name,
        "insert_edit_into_file",
        "Tool name should match",
      );
      assert.ok(
        Object.keys(result.arguments as Record<string, unknown>).includes(
          "code",
        ),
        "Arguments should include code",
      );
      {
        const codeValue = (result.arguments as Record<string, unknown>)["code"];
        const codeStr =
          typeof codeValue === "string" ? codeValue : String(codeValue ?? "");
        assert.ok(
          codeStr.includes("<!DOCTYPE html>"),
          "HTML in code param should be preserved",
        );
        assert.ok(
          codeStr.includes("if (x < 10 && y > 5)"),
          "JS comparison operators should be preserved",
        );
      }
      {
        const codeValue = (result.arguments as Record<string, unknown>)["code"];
        const codeStr =
          typeof codeValue === "string" ? codeValue : String(codeValue ?? "");
        assert.ok(
          codeStr.includes('<img src="image.jpg">'),
          "Self-closing HTML tags should be preserved",
        );
      }
    });
  });

  describe("Accumulated buffer parsing with HTML in tool", function () {
    it("process and accumulate XML with HTML content", function () {
      const knownToolNames: string[] = ["insert_edit_into_file"];
      const contents = chunks.map((chunk) => {
        const data = chunk.match(/data: (\{.*\})\n\n/)?.[1];
        return data
          ? (JSON.parse(data).choices?.[0]?.delta?.content ?? "")
          : "";
      });
      const detector = new CallDetector(knownToolNames);
      const [toolCallResult] = contents.flatMap(
        (content) => detector.add(content).calls,
      );

      assert.ok(toolCallResult, "Should successfully parse tool call");
      assert.strictEqual(
        toolCallResult.name,
        "insert_edit_into_file",
        "Tool name should match",
      );
      assert.ok(
        Object.keys(
          toolCallResult.arguments as Record<string, unknown>,
        ).includes("code"),
        "Arguments should include code",
      );
      {
        const codeValue = (toolCallResult.arguments as Record<string, unknown>)[
          "code"
        ];
        const codeStr =
          typeof codeValue === "string" ? codeValue : String(codeValue ?? "");
        assert.ok(
          codeStr.includes("<!DOCTYPE html>"),
          "HTML content should be preserved",
        );
        assert.ok(
          codeStr.includes("if (x < 10 && y > 5)"),
          "JS comparison operators should be preserved",
        );
      }
    });
  });
});
