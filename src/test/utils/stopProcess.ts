import { once } from "node:events";

import type { ChildProcess } from "node:child_process";

/**
 * Stop a child process and wait until it is gone. Windows refuses to delete a
 * directory while a process still runs in it.
 */
export async function stopProcess(
  child: ChildProcess | undefined,
): Promise<void> {
  if (child?.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = once(child, "exit");
  child.kill();
  await exited;
}
