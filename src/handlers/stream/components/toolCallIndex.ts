// Some backends (Gemini) send whole tool calls without `index`. Key by
// index, then id, then treat an anonymous fragment as part of the last call.
export class ToolCallIndexer {
  private readonly byId = new Map<string, number>();
  private last = -1;
  private next = 0;

  assign(call: { index?: unknown; id?: unknown }): number {
    const id = typeof call.id === "string" && call.id !== "" ? call.id : "";
    if (typeof call.index === "number") {
      this.remember(call.index, id);
      return call.index;
    }
    const known = id ? this.byId.get(id) : undefined;
    if (known !== undefined) {
      this.last = known;
      return known;
    }
    const index = id || this.last < 0 ? this.next : this.last;
    this.remember(index, id);
    return index;
  }

  private remember(index: number, id: string): void {
    if (id) {
      this.byId.set(id, index);
    }
    this.last = index;
    this.next = Math.max(this.next, index + 1);
  }
}
