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

export function validateTools(tools: unknown): string | null {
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
    const name = toolName(tool);
    if (typeof name !== "string" || !TOOL_NAME.test(name)) {
      return `Invalid tool name ${JSON.stringify(name)}: use letters, digits, "_", "-", "." or ":" (max 128)`;
    }
  }
  return null;
}
