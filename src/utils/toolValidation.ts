const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_TOOLS = 256;

/** Returns an error message for an invalid `tools` array, or null. */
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
  for (const tool of tools as Array<{ function?: { name?: unknown } }>) {
    const name = tool?.function?.name;
    if (typeof name !== "string" || !TOOL_NAME.test(name)) {
      return `Invalid tool name ${JSON.stringify(name)}: use letters, digits, "_", "-", "." or ":" (max 128)`;
    }
  }
  return null;
}
