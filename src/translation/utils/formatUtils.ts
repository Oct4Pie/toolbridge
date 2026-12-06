import type { GenericLLMRequest, GenericTool } from "../types/generic.js";

export function hasTools(req: GenericLLMRequest): boolean {
  return Array.isArray(req.tools) && req.tools.length > 0;
}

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
