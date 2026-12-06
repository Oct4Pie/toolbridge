import type { GenericTool } from "../types/generic.js";

export function extractToolNames(
  tools: Array<{ function: { name: string } } | GenericTool>,
): string[] {
  if (!Array.isArray(tools) || tools.length === 0) {
    return [];
  }

  return tools
    .map((tool) => tool.function.name)
    .filter(
      (name): name is string => typeof name === "string" && name.length > 0,
    );
}
