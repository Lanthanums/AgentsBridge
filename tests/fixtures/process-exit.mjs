import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { processPresence } from "../../native/process-tree.mjs";

// Only a running child is eligible for another poll. An inaccessible PID
// must fail the test immediately, even if a later query would say "exited".
export async function waitForFixtureExit(pid, timeout) {
  const signal = AbortSignal.timeout(timeout);
  for (;;) {
    const state = processPresence(pid);
    if (state === "exited") return;
    assert.equal(state, "running", `Cannot confirm fixture process state for ${pid}`);
    await delay(20, undefined, { signal });
  }
}
