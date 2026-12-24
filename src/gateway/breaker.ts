export type BreakerState = "closed" | "open" | "half_open";
type Outcome = "answering" | "success" | "failure" | "cancelled";

export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private epoch = 0;
  private state: BreakerState = "closed";

  constructor(
    private readonly threshold: number,
    private readonly cooldownMs: number,
    private readonly onState: (state: BreakerState) => void,
    private readonly now = () => performance.now(),
  ) {
    onState(this.state);
  }

  acquire(): ((outcome: Outcome) => void) | undefined {
    if (this.state === "half_open") {
      return undefined;
    }
    if (this.state === "open") {
      if (this.now() - this.openedAt < this.cooldownMs) {
        return undefined;
      }
      this.transition("half_open");
    }
    let epoch = this.epoch;
    let completed = false;
    return (outcome) => {
      if (completed || epoch !== this.epoch) {
        return;
      }
      if (outcome === "answering") {
        if (this.state === "half_open") {
          // Let the others in while this answer goes on, but until a request
          // succeeds, a single failure is enough to open it again.
          this.failures = this.threshold - 1;
          this.transition("closed");
          epoch = this.epoch;
        }
        return;
      }
      completed = true;
      if (outcome === "success") {
        this.failures = 0;
        this.transition("closed");
      } else if (
        this.state === "half_open" ||
        (outcome === "failure" && ++this.failures >= this.threshold)
      ) {
        this.openedAt = this.now();
        this.transition("open");
      }
    };
  }

  private transition(state: BreakerState): void {
    if (this.state === state) {
      return;
    }
    this.epoch++;
    this.state = state;
    this.onState(state);
  }
}
