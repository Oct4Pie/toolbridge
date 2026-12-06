export function formatSSEChunk(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

export function parseSSEDataLine(line: string): string | null {
  if (!line.startsWith("data:")) {
    return null;
  }
  return line.slice(line.startsWith("data: ") ? 6 : 5).trim();
}
