import assert from "node:assert/strict";

import { toolSchemasOf } from "../../../parsers/xml/core/declaredTypes.js";
import { CallDetector, findToolCalls } from "../../../parsers/callDetector.js";

import type { ExtractedToolCall } from "../../../types/index.js";

const tools = [
  {
    type: "function",
    function: {
      name: "get_weather",
      parameters: {
        type: "object",
        properties: {
          city: { type: "string" },
          days: { type: "integer" },
          units: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
  {
    type: "function",
    function: { name: "get_time", parameters: { type: "object" } },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
      },
    },
  },
];
const names = tools.map((tool) => tool.function.name);
const schemas = toolSchemasOf(tools);

interface Read {
  text: string;
  calls: ExtractedToolCall[];
}

const whole = (reply: string): Read => findToolCalls(reply, names, schemas);

const streamed =
  (size: number) =>
  (reply: string): Read => {
    const detector = new CallDetector(names, schemas);
    const parts = [];
    for (let i = 0; i < reply.length; i += size) {
      parts.push(detector.add(reply.slice(i, i + size)));
    }
    parts.push(detector.finish());
    return {
      text: parts.map((part) => part.text).join(""),
      calls: parts.flatMap((part) => part.calls),
    };
  };

const ways = [
  ["whole", whole],
  ["in one piece", streamed(100_000)],
  ["in pieces of 7", streamed(7)],
  ["in pieces of 2", streamed(2)],
  ["one character at a time", streamed(1)],
] as const;

const paris = {
  name: "get_weather",
  arguments: { city: "Paris", days: 3 },
};
const json =
  '{"name": "get_weather", "arguments": {"city": "Paris", "days": 3}}';
const args = '{"city": "Paris", "days": 3}';

const formats: Record<string, string> = {
  "Qwen and Hermes": `<tool_call>\n${json}\n</tool_call>`,
  "Hermes with the name last": `<tool_call>\n{"arguments": ${args}, "name": "get_weather"}\n</tool_call>`,
  "Hermes without its closing tag": `<tool_call>\n${json}`,
  Nemotron: `<function-call>\n${json}\n</function-call>`,
  "Qwen Coder":
    "<tool_call>\n<function=get_weather>\n<parameter=city>\nParis\n</parameter>\n<parameter=days>\n3\n</parameter>\n</function>\n</tool_call>",
  "Qwen Coder without <tool_call>":
    "<function=get_weather>\n<parameter=city>\nParis\n</parameter>\n<parameter=days>\n3\n</parameter>\n</function>",
  "Llama 3.1": `<function=get_weather>${args}</function>`,
  "Llama 3.1 with <|python_tag|>": `<|python_tag|>{"name": "get_weather", "parameters": ${args}}<|eom_id|>`,
  "GLM 4.5":
    "<tool_call>get_weather\n<arg_key>city</arg_key>\n<arg_value>Paris</arg_value>\n<arg_key>days</arg_key>\n<arg_value>3</arg_value>\n</tool_call>",
  "GLM 4.7":
    "<tool_call>get_weather<arg_key>city</arg_key><arg_value>Paris</arg_value><arg_key>days</arg_key><arg_value>3</arg_value></tool_call>",
  "<invoke>":
    '<invoke name="get_weather">\n<parameter name="city">Paris</parameter>\n<parameter name="days">3</parameter>\n</invoke>',
  "<function_calls>":
    '<function_calls>\n<invoke name="get_weather">\n<parameter name="city">Paris</parameter>\n<parameter name="days">3</parameter>\n</invoke>\n</function_calls>',
  MiniMax:
    '<minimax:tool_call>\n<invoke name="get_weather">\n<parameter name="city">Paris</parameter>\n<parameter name="days">3</parameter>\n</invoke>\n</minimax:tool_call>',
  "DeepSeek V3": `<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>get_weather\n\`\`\`json\n${args}\n\`\`\`<｜tool▁call▁end｜><｜tool▁calls▁end｜>`,
  "DeepSeek V3.1": `<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>get_weather<｜tool▁sep｜>${args}<｜tool▁call▁end｜><｜tool▁calls▁end｜>`,
  "DeepSeek V3.2":
    '<｜DSML｜function_calls>\n<｜DSML｜invoke name="get_weather">\n<｜DSML｜parameter name="city" string="true">Paris</｜DSML｜parameter>\n<｜DSML｜parameter name="days" string="false">3</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>',
  "DeepSeek V4":
    '<｜DSML｜tool_calls>\n<｜DSML｜invoke name="get_weather">\n<｜DSML｜parameter name="city" string="true">Paris</｜DSML｜parameter>\n<｜DSML｜parameter name="days" string="false">3</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>',
  "DeepSeek V4.1":
    '<｜DSML｜ calls>\n<｜DSML｜ invoke name="get_weather">\n<｜DSML｜ parameter name="city" string="true">Paris</｜DSML｜ parameter>\n<｜DSML｜ parameter name="days" string="false">3</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>',
  Kimi: `<|tool_calls_section_begin|><|tool_call_begin|>functions.get_weather:0<|tool_call_argument_begin|>${args}<|tool_call_end|><|tool_calls_section_end|>`,
  Mistral: `[TOOL_CALLS] [${json}]`,
  "Mistral with [ARGS]": `[TOOL_CALLS]get_weather[ARGS]${args}`,
  "JSON in the wrapper": `<toolbridge_calls>\n${json}\n</toolbridge_calls>`,
  "a JSON list in the wrapper": `<toolbridge_calls>[${json}]</toolbridge_calls>`,
  "a JSON code block in the wrapper": `<toolbridge_calls>\n\`\`\`json\n${json}\n\`\`\`\n</toolbridge_calls>`,
  "<invoke> in the wrapper":
    '<toolbridge_calls>\n<invoke name="get_weather">\n<parameter name="city">Paris</parameter>\n<parameter name="days">3</parameter>\n</invoke>\n</toolbridge_calls>',
  "<name> and <arguments> in <call>":
    '<toolbridge_calls>\n<call>\n<name>get_weather</name>\n<arguments>\n<parameter name="city">Paris</parameter>\n<parameter name="days">3</parameter>\n</arguments>\n</call>\n</toolbridge_calls>',
  "<name> and <parameter> in <call>":
    "<toolbridge_calls>\n<call>\n<name>get_weather</name>\n<parameter>\n<name>city</name>\n<value>Paris</value>\n</parameter>\n<parameter>\n<name>days</name>\n<value>3</value>\n</parameter>\n</call>\n</toolbridge_calls>",
  "<name> and JSON in <call>": `<toolbridge_calls>\n<call>\n<name>get_weather</name>\n<arguments>${args}</arguments>\n</call>\n</toolbridge_calls>`,
  "<call name>":
    '<toolbridge_calls>\n<call name="get_weather">\n<parameter name="city">Paris</parameter>\n<parameter name="days">3</parameter>\n</call>\n</toolbridge_calls>',
  "<name> in the wrapper":
    "<toolbridge_calls>\n<name>get_weather</name>\n<parameter>\n<name>city</name>\n<value>Paris</value>\n</parameter>\n<parameter>\n<name>days</name>\n<value>3</value>\n</parameter>\n</toolbridge_calls>",
  "<tool_name> and <parameters> in the wrapper":
    "<toolbridge_calls>\n<tool_name>get_weather</tool_name>\n<parameters>\n<city>Paris</city>\n<days>3</days>\n</parameters>\n</toolbridge_calls>",
  "<parameters> in the tool's tag":
    "<toolbridge_calls>\n<get_weather>\n<parameters>\n<city>Paris</city>\n<days>3</days>\n</parameters>\n</get_weather>\n</toolbridge_calls>",
  "<parameter name> in the tool's tag":
    '<toolbridge_calls>\n<get_weather>\n<parameter name="city">Paris</parameter>\n<parameter name="days">3</parameter>\n</get_weather>\n</toolbridge_calls>',
};

/** Read only when there is nothing else in the reply. */
const wholeReplies: Record<string, string> = {
  JSON: json,
  "JSON in several lines": JSON.stringify(
    { name: "get_weather", parameters: paris.arguments },
    null,
    2,
  ),
  "JSON with a type": `{"type": "function", "name": "get_weather", "parameters": ${args}}`,
  "a JSON list": `[${json}]`,
  "JSON with tool_calls": `{"tool_calls": [${json}]}`,
  "JSON with tool_calls as in OpenAI's API": JSON.stringify({
    tool_calls: [
      {
        id: "call_1",
        type: "function",
        function: { name: "get_weather", arguments: args },
      },
    ],
  }),
  "a JSON code block": `\`\`\`json\n${json}\n\`\`\``,
  "a code block without a language": `\n\`\`\`\n${json}\n\`\`\`\n`,
  "a code block with <tool_call>": `\`\`\`xml\n<tool_call>\n${json}\n</tool_call>\n\`\`\``,
};

describe("Calls in the formats that models know", () => {
  for (const [way, read] of ways) {
    describe(way, () => {
      for (const [format, reply] of Object.entries(formats)) {
        it(`reads ${format}`, () => {
          assert.deepEqual(read(reply), { text: "", calls: [paris] });
          assert.deepEqual(read(`I'll look it up.\n\n${reply}`), {
            text: "I'll look it up.\n\n",
            calls: [paris],
          });
          assert.deepEqual(
            read(`<think>The ${reply} format?</think>${reply}`).calls,
            [paris],
          );
        });
      }

      for (const [format, reply] of Object.entries(wholeReplies)) {
        it(`reads ${format} if it is the whole reply`, () => {
          assert.deepEqual(read(reply).calls, [paris]);
          assert.deepEqual(read(reply).text.trim(), "");
          assert.deepEqual(
            read(`<think>Weather, then.</think>\n${reply}`).calls,
            [paris],
          );
          for (const example of [
            `A call looks like this:\n${reply}`,
            `${reply}\nThat's what a call looks like.`,
          ]) {
            assert.deepEqual(read(example), { text: example, calls: [] });
          }
        });
      }

      for (const reply of [
        "Qwen puts calls in `<tool_call>` tags.",
        "Qwen puts calls in <tool_call> tags.",
        `Qwen writes \`<tool_call>${json}</tool_call>\`.`,
        `Qwen writes:\n\n\`\`\`\n<tool_call>\n${json}\n</tool_call>\n\`\`\`\n\nThat's all.`,
        "Use <function=get_weather> for that.",
        '<invoke name="get_weather"> starts a call.',
        "[TOOL_CALLS] comes before a call.",
        "See [the docs] and a[0] < b[1].",
        '<tool_call>\n{"name": "unknown", "arguments": {}}\n</tool_call>',
        '<invoke name="unknown"><parameter name="a">b</parameter></invoke>',
        '<tool_call>\n{"name": "get_weather", "arguments": {"city": "Par',
        "<tool_call>get_time",
        "<tool_call>get_weather\n<arg_key>city</arg_key>\n<arg_value>Paris</arg_value>\n",
        "<function=get_weather>\n<parameter=city>\nParis\n</parameter>\n",
        '<invoke name="get_weather"><parameter name="city">Paris</parameter>',
        '[{"name": "get_weather", "description": "Tells the weather"}]',
        '{"name": "get_weather", "parameters": {"type": "object", "properties": {"city": {}}}}',
        '{"name": "Paris", "arguments": 3}',
        "<toolbridge_calls><call><name>unknown</name></call></toolbridge_calls>",
        "<toolbridge_calls><name>get_weather</name> tells the weather.</toolbridge_calls>",
        '{"tool_calls": []}',
        '{"tool_calls": "none"}',
        '{"tool_calls": [{"name": "unknown", "arguments": {}}]}',
        '{"tool_calls": [{"type": "function", "function": {"name": "get_weather", "description": "Tells the weather"}}]}',
        '{"tool_calls": [{"name": "get_weather", "arguments": {"city": "Par',
        "```json\n[1, 2, 3]\n```",
        "```ts\nconst a = 1;\n```\nThat's it.",
        "- `a`\n- it's `b\n- `c`",
      ]) {
        it(`leaves ${JSON.stringify(reply)} as it is`, () => {
          assert.deepEqual(read(reply), { text: reply, calls: [] });
        });
      }

      it("reads several calls", () => {
        const time = { name: "get_time", arguments: { zone: "UTC" } };
        const both = [paris, time];
        const second = '{"name": "get_time", "arguments": {"zone": "UTC"}}';
        for (const reply of [
          `<tool_call>\n${json}\n</tool_call>\n<tool_call>\n${second}\n</tool_call>`,
          `<tool_call>\n${json}\n${second}\n</tool_call>`,
          `[TOOL_CALLS][${json}, ${second}]`,
          `<|python_tag|>${json}; ${second}`,
          `<toolbridge_calls>\n${json}\n${second}\n</toolbridge_calls>`,
          `\`\`\`json\n${json}\n${second}\n\`\`\``,
          `<function=get_weather>${args}</function><function=get_time>{"zone":"UTC"}</function>`,
          `<tool_call>${json}</tool_call><toolbridge_calls><get_time><zone>UTC</zone></get_time></toolbridge_calls>`,
          '<toolbridge_calls>\n<call>\n<name>get_weather</name>\n<arguments>\n<argument name="city">Paris</argument>\n<argument name="days">3</argument>\n</arguments>\n</call>\n<call>\n<name>get_time</name>\n<arguments>\n<argument name="zone">UTC</argument>\n</arguments>\n</call>\n</toolbridge_calls>\n</toolbridge_calls>',
        ]) {
          assert.deepEqual(read(reply).calls, both, reply);
        }
      });

      it("reads arguments in a single <parameter>", () => {
        const inner = "<city>Paris</city><days>3</days>";
        for (const reply of [
          `<toolbridge_calls><get_weather><parameter>${inner}</parameter></get_weather></toolbridge_calls>`,
          `<toolbridge_calls><call><name>get_weather</name><parameter>${inner}</parameter></call></toolbridge_calls>`,
        ]) {
          assert.deepEqual(read(reply).calls, [paris], reply);
        }
      });

      it("reads function calls with text around them in the wrapper", () => {
        const reply = `<toolbridge_calls>First get_weather(${args}), then get_time({}).</toolbridge_calls>`;
        assert.deepEqual(read(reply), {
          text: "",
          calls: [paris, { name: "get_time", arguments: {} }],
        });
      });

      it("keeps arguments as they are written", () => {
        const content =
          '```js\nif (a < b && c) { x["}"] = "<think>&amp;</tool_call>"; }\n```\n<tool_call>{}</tool_call>\n</parameter> <Bash>';
        const call = {
          name: "write_file",
          arguments: { path: "a.md", content },
        };
        const written = JSON.stringify(call);
        for (const reply of [
          `<tool_call>\n${written}\n</tool_call>`,
          `[TOOL_CALLS][${written}]`,
          `<toolbridge_calls>\n${written}\n</toolbridge_calls>`,
          `<toolbridge_calls>\n[${written.slice(0, -1)}\n</toolbridge_calls>`,
          `<function=write_file>\n<parameter=path>\na.md\n</parameter>\n<parameter=content>\n${content}\n</parameter>\n</function>`,
          `<invoke name="write_file"><parameter name="path">a.md</parameter><parameter name="content">${content}</parameter></invoke>`,
          `<toolbridge_calls><call><name>write_file</name><arguments><parameter name="path">a.md</parameter><parameter name="content">${content}</parameter></arguments></call></toolbridge_calls>`,
          `<toolbridge_calls><write_file><parameter name="path">a.md</parameter><parameter name="content">${content}</parameter></write_file></toolbridge_calls>`,
          `<tool_call>write_file\n<arg_key>path</arg_key>\n<arg_value>a.md</arg_value>\n<arg_key>content</arg_key>\n<arg_value>${content}</arg_value>\n</tool_call>`,
        ]) {
          assert.deepEqual(read(reply).calls, [call], reply);
        }
      });

      it("keeps the wrapper's own tags in JSON", () => {
        const content = "<think> </toolbridge_calls> <toolbridge_calls> {[\\";
        const call = { name: "write_file", arguments: { content } };
        const written = JSON.stringify(call);
        for (const inner of [
          `${written}\n${json}`,
          `[${written}, ${json}]`,
          `[${written}, ${json}`,
        ]) {
          const reply = `<toolbridge_calls>\n${inner}\n</toolbridge_calls>`;
          assert.deepEqual(read(reply).calls, [call, paris], reply);
        }
      });

      it("keeps an argument without its closing tag", () => {
        const content =
          '\n<form>\n<path d="M0" />\n<button>Find &amp; open</button>\n</form>\n';
        const call = {
          name: "write_file",
          arguments: { path: "a.html", content },
        };
        for (const reply of [
          `<toolbridge_calls><write_file><path>a.html</path><content>${content}</toolbridge_calls>`,
          `<toolbridge_calls><write_file><path>a.html</path><content>${content}</write_file></toolbridge_calls>`,
          `<write_file><path>a.html<content>${content}</content></write_file>`,
        ]) {
          assert.deepEqual(read(reply).calls, [call], reply);
        }
      });

      it("doesn't look for calls in the arguments of others", () => {
        const content = `<tool_call>${json}</tool_call>`;
        const call = {
          name: "write_file",
          arguments: { path: "a.md", content },
        };
        const xml =
          "<write_file><path>a.md</path><content>" +
          content +
          "</content></write_file>";
        assert.deepEqual(read(xml).calls, [call]);
        const inner = "<get_time><zone>UTC</zone></get_time>";
        assert.deepEqual(
          read(
            `<tool_call>${JSON.stringify({ name: "write_file", arguments: { content: inner } })}</tool_call>`,
          ).calls,
          [{ name: "write_file", arguments: { content: inner } }],
        );
      });

      it("reads values by their declared types", () => {
        assert.deepEqual(
          read(
            '<invoke name="get_weather"><parameter name="city">123</parameter><parameter name="days">3</parameter><parameter name="units">["C", "F"]</parameter></invoke>',
          ).calls,
          [
            {
              name: "get_weather",
              arguments: { city: "123", days: 3, units: ["C", "F"] },
            },
          ],
        );
      });

      it("reads DSML values by what their tags say", () => {
        const parameter = (name: string, isString: boolean, value: string) =>
          `<｜DSML｜parameter name="${name}" string="${isString}">${value}</｜DSML｜parameter>`;
        assert.deepEqual(
          read(
            `<｜DSML｜tool_calls><｜DSML｜invoke name="get_time">${parameter("a", true, "1")}${parameter("b", false, "1")}${parameter("c", false, '{"d": [true]}')}</｜DSML｜invoke></｜DSML｜tool_calls>`,
          ).calls,
          [{ name: "get_time", arguments: { a: "1", b: 1, c: { d: [true] } } }],
        );
      });

      it("reads arguments that look like a schema", () => {
        const properties = { title: "Notes" };
        const call = { name: "write_file", arguments: { properties } };
        assert.deepEqual(
          read(`<tool_call>${JSON.stringify(call)}</tool_call>`).calls,
          [call],
        );
      });

      it("reads calls without arguments", () => {
        for (const reply of [
          "<tool_call>get_time</tool_call>",
          "<toolbridge_calls><call><name>get_time</name></call></toolbridge_calls>",
          '<toolbridge_calls><call name="get_time"></call></toolbridge_calls>',
          '<invoke name="get_time"></invoke>',
          "<function=get_time>\n</function>",
          '<tool_call>{"name": "get_time", "arguments": {}}</tool_call>',
          '<tool_call>{"name": "get_time", "arguments": "{}"}</tool_call>',
        ]) {
          assert.deepEqual(read(reply).calls, [
            { name: "get_time", arguments: {} },
          ]);
        }
      });

      it("reads calls that lack their last brackets", () => {
        for (const reply of [
          `<tool_call>\n${json.slice(0, -1)}\n</tool_call>`,
          `<tool_call>${json.slice(0, -2)}</tool_call>`,
          `<toolbridge_calls>\n[${json}\n</toolbridge_calls>`,
          `<toolbridge_calls>\n[${json}</toolbridge_calls>\n</toolbridge_calls>`,
          `<toolbridge_calls>\n${json.slice(0, -1)}\n</toolbridge_calls>`,
        ]) {
          assert.deepEqual(read(reply).calls, [paris], reply);
        }
      });

      it("reads calls with a bracket too many", () => {
        const edit = {
          name: "write_file",
          arguments: { path: "a.md", content: "b" },
        };
        for (const reply of [
          `<toolbridge_calls>\n${json}}\n${JSON.stringify(edit)}\n</toolbridge_calls>`,
          `<toolbridge_calls>\n${json}]\n{"name": "write_file", "arguments": {"path": "a.md"}, "content": "b"}}\n</toolbridge_calls>`,
          `<tool_call>\n${json}}\n</tool_call>\n<tool_call>${JSON.stringify(edit)}</tool_call>`,
        ]) {
          assert.deepEqual(read(reply).calls, [paris, edit], reply);
        }
      });

      it("doesn't complete calls that were cut off", () => {
        for (const reply of [
          `<tool_call>\n${json.slice(0, -1)}`,
          `<toolbridge_calls>\n${json.slice(0, -1)}`,
          `<toolbridge_calls>\n[${json}, ${json.slice(0, -2)}`,
          `<toolbridge_calls>\n${json.slice(0, -4)}\n</toolbridge_calls>`,
        ]) {
          assert.deepEqual(read(reply).calls, [], reply);
        }
      });

      it("reads line breaks in JSON strings", () => {
        assert.deepEqual(
          read(
            '<tool_call>{"name": "write_file", "arguments": {"content": "a\n\tb \\"c\\""}}</tool_call>',
          ).calls,
          [{ name: "write_file", arguments: { content: 'a\n\tb "c"' } }],
        );
      });

      it("stops at a made-up result", () => {
        const call = `<tool_call>${json}</tool_call>`;
        assert.deepEqual(
          read(`${call}\n<tool_result>Sunny</tool_result>\n${call}`).calls,
          [paris],
        );
      });
    });
  }

  it("passes on text as it arrives", () => {
    const detector = new CallDetector(names, schemas);
    const passed = [
      "```json\n",
      '{"name": "get_weather",',
      ' "arguments": {}}\n```\n',
      "That's",
      " a call. <tool_call>",
      " is a tag, as <func",
      "tion=x> is.",
    ].map((text) => detector.add(text).text);
    assert.deepEqual(passed, [
      "",
      "",
      "",
      '```json\n{"name": "get_weather", "arguments": {}}\n```\nThat\'s',
      " a call. ",
      "<tool_call> is a tag, as ",
      "<function=x> is.",
    ]);
  });

  it("reads long calls in a short time", () => {
    const content = 'const a = { b: "c" };\n'.repeat(40_000);
    const call = { name: "write_file", arguments: { content } };
    for (const reply of [
      `<tool_call>${JSON.stringify(call)}</tool_call>`,
      `[TOOL_CALLS][${JSON.stringify(call)}]`,
      `<toolbridge_calls>${JSON.stringify(call)}</toolbridge_calls>`,
      JSON.stringify(call),
      `\`\`\`json\n${JSON.stringify(call)}\n\`\`\``,
      `<function=write_file><parameter=content>\n${content}\n</parameter></function>`,
      `<invoke name="write_file"><parameter name="content">${content}</parameter></invoke>`,
    ]) {
      const start = performance.now();
      assert.deepEqual(streamed(20)(reply).calls, [call]);
      assert.ok(performance.now() - start < 2000);
    }
  });
});
