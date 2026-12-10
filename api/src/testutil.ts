/**
 * Test-only helper: stop a spawned server and remove its temp SQLite file.
 *
 * Windows cannot delete a file another process still holds open, so a bare
 * `proc.kill(); rmSync(db)` races and throws EPERM in the after() hook.
 * Wait for the exit event, then retry the delete briefly.
 */
import { rmSync } from "node:fs";

export async function stopAndRemove(proc: any, dbPath: string): Promise<void> {
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    await new Promise<void>((resolve) => {
      const safety = setTimeout(resolve, 3000); // never hang the suite
      proc.on("exit", () => {
        clearTimeout(safety);
        resolve();
      });
      proc.kill();
    });
  }
  for (let i = 0; i < 30; i++) {
    try {
      rmSync(dbPath, { force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100)); // SQLite releases a tick late
    }
  }
}
