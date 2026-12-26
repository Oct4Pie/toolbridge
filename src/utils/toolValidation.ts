const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_TOOLS = 256;

function toolName(tool: unknown): unknown {
  const record = tool as {
    type?: unknown;
    function?: { name?: unknown };
    custom?: { name?: unknown };
  } | null;
  return record?.type === "custom"
    ? record.custom?.name
    : record?.function?.name;
}

function toolError(tool: unknown, acceptCustom: boolean): string | null {
  const type = (tool as { type?: unknown } | null)?.type;
  if (type === "custom" && !acceptCustom) {
    return "Custom tools are only supported on the OpenAI endpoints";
  }
  const name = toolName(tool);
  return typeof name === "string" && TOOL_NAME.test(name)
    ? null
    : `Invalid tool name ${JSON.stringify(name)}: use letters, digits, "_", "-", "." or ":" (max 128)`;
}

/** Only the OpenAI API has custom tools, so only its handler may accept them. */
export function validateTools(
  tools: unknown,
  acceptCustom = false,
): string | null {
  if (tools === undefined || tools === null) {
    return null;
  }
  if (!Array.isArray(tools)) {
    return '"tools" must be an array';
  }
  if (tools.length > MAX_TOOLS) {
    return `"tools" may contain at most ${MAX_TOOLS} entries`;
  }
  for (const tool of tools) {
    const error = toolError(tool, acceptCustom);
    if (error) {
      return error;
    }
  }
  return null;
}
