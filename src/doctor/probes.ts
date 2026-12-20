export const protocols = ["chat", "responses", "messages"] as const;
export type Protocol = (typeof protocols)[number];

interface FunctionTool {
  name: string;
  description: string;
  parameters: object;
}

export interface Call {
  name: string;
  args: unknown;
  namespace?: string;
  custom?: boolean;
}

export interface Probe {
  id: string;
  prompt: string;
  tools: FunctionTool[];
  expected: Call[];
  choice: "auto" | "required" | "none";
  reply?: string;
  shape?: "namespace" | "custom";
  followup?: boolean;
}

const defineTool = (
  name: string,
  description: string,
  properties: object,
): FunctionTool => ({
  name,
  description,
  parameters: {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  },
});

const city = { type: "string" };
const weather = defineTool("get_weather", "Look up the weather for one city.", {
  city,
});
const time = defineTool("get_time", "Look up the time for one city.", { city });
const route = defineTool(
  "plan_route",
  "Plan a route through the named stops.",
  {
    route: {
      type: "object",
      properties: {
        stops: { type: "array", items: city },
        express: { type: "boolean" },
      },
      required: ["stops", "express"],
      additionalProperties: false,
    },
  },
);
const oslo = { name: weather.name, args: { city: "Oslo" } };
const toolResult = "The result code is violet-618.";

const basic: Probe[] = [
  {
    id: "required",
    prompt: "Call get_weather with city Oslo.",
    tools: [weather],
    expected: [oslo],
    choice: "required",
  },
  {
    id: "parallel",
    prompt:
      "In one turn call get_weather for Oslo and get_time for Lima. Use both tools.",
    tools: [weather, time],
    expected: [oslo, { name: time.name, args: { city: "Lima" } }],
    choice: "auto",
  },
  {
    id: "nested",
    prompt:
      'Call plan_route with route {"stops":["Oslo","Lima"],"express":true}.',
    tools: [route],
    expected: [
      {
        name: route.name,
        args: { route: { stops: ["Oslo", "Lima"], express: true } },
      },
    ],
    choice: "auto",
  },
  {
    id: "auto-text",
    prompt: "Reply with only READY. Do not call any tool.",
    tools: [weather],
    expected: [],
    choice: "auto",
    reply: "READY",
  },
  {
    id: "tool-result",
    prompt:
      "Use get_weather for Oslo. After receiving the tool result, reply with only the result code.",
    tools: [weather],
    expected: [],
    choice: "none",
    reply: "violet-618",
    followup: true,
  },
];
const customTool = {
  type: "custom",
  name: "record_note",
  description: "Store a plain text note.",
  format: { type: "text" },
};
const codex: Probe[] = [
  {
    id: "namespace",
    shape: "namespace",
    tools: [weather],
    prompt: "Call get_weather in the mcp__weather namespace with city Oslo.",
    expected: [{ ...oslo, namespace: "mcp__weather" }],
    choice: "auto",
  },
  {
    id: "custom",
    shape: "custom",
    prompt:
      "Call record_note with the literal input sky is blue. Do not quote or wrap it.",
    tools: [],
    expected: [{ name: "record_note", args: "sky is blue", custom: true }],
    choice: "auto",
  },
];

export function probesFor(protocol: Protocol): Probe[] {
  return protocol === "responses" ? [...basic, ...codex] : basic;
}

const chatCalls = [
  {
    id: "call_fixture",
    type: "function",
    function: { name: oslo.name, arguments: JSON.stringify(oslo.args) },
  },
];

export interface ProbeMode {
  stream: boolean;
  control?: boolean;
}

function responseRequest(
  common: object,
  user: object,
  probe: Probe,
  control: boolean | undefined,
) {
  const input = probe.followup
    ? [
        user,
        {
          type: "function_call",
          call_id: "call_fixture",
          name: oslo.name,
          arguments: JSON.stringify(oslo.args),
        },
        {
          type: "function_call_output",
          call_id: "call_fixture",
          output: toolResult,
        },
      ]
    : [user];
  const tools = probe.tools.map((fn) => ({ type: "function", ...fn }));
  const definitions =
    probe.shape === "namespace"
      ? [
          {
            type: "namespace",
            name: "mcp__weather",
            description: "Weather tools",
            tools,
          },
        ]
      : probe.shape === "custom"
        ? [customTool]
        : tools;
  return {
    ...common,
    input,
    max_output_tokens: 384,
    store: false,
    ...(control
      ? {}
      : {
          tools: definitions,
          tool_choice: probe.choice,
          parallel_tool_calls: true,
        }),
  };
}

function prompt(probe: Probe, control: boolean | undefined) {
  if (!control || !probe.expected.length) {
    return probe.prompt;
  }
  const definitions = probe.shape === "custom" ? [customTool] : probe.tools;
  return (
    probe.prompt +
    ` Return only a JSON array of calls with name and arguments fields. Available tool definitions: ${JSON.stringify(definitions)}.`
  );
}

export function requestBody(
  protocol: Protocol,
  model: string,
  probe: Probe,
  { stream, control }: ProbeMode,
): object {
  const user = { role: "user", content: prompt(probe, control) };
  const common = { model, temperature: 0, stream };
  if (protocol === "chat") {
    const messages = probe.followup
      ? [
          user,
          { role: "assistant", content: null, tool_calls: chatCalls },
          { role: "tool", tool_call_id: "call_fixture", content: toolResult },
        ]
      : [user];
    return {
      ...common,
      messages,
      max_tokens: 384,
      ...(control
        ? {}
        : {
            tools: probe.tools.map((fn) => ({
              type: "function",
              function: fn,
            })),
            tool_choice: probe.choice,
          }),
    };
  }
  if (protocol === "responses") {
    return responseRequest(common, user, probe, control);
  }
  const messages = probe.followup
    ? [
        user,
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_fixture",
              name: oslo.name,
              input: oslo.args,
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_fixture",
              content: toolResult,
            },
          ],
        },
      ]
    : [user];
  return {
    ...common,
    messages,
    max_tokens: 384,
    ...(control
      ? {}
      : {
          tools: probe.tools.map(({ name, description, parameters }) => ({
            name,
            description,
            input_schema: parameters,
          })),
          tool_choice: {
            type: probe.choice === "required" ? "any" : probe.choice,
          },
        }),
  };
}
