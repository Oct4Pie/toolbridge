import type { GenericTool } from "../types/generic.js";

type NamedTool =
  { function: { name: string } } | { custom: { name: string } } | GenericTool;

export function extractToolNames(tools: NamedTool[]): string[] {
  if (!Array.isArray(tools) || tools.length === 0) {
    return [];
  }

  return tools
    .map((tool) =>
      "function" in tool ? tool.function?.name : tool.custom?.name,
    )
    .filter(
      (name): name is string => typeof name === "string" && name.length > 0,
    );
}
