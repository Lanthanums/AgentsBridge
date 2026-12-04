import { callEndpoint, endpoint } from "../src/bridge/client.mjs";
import { taskInFlight } from "../src/bridge/task-events.mjs";
let target, ping;
try {
  target = endpoint();
  ping = await callEndpoint(target, "ping", {}, { signal: AbortSignal.timeout(1500) });
} catch (error) {
  if (error.code === "ENOENT" || error.cause?.code === "ECONNREFUSED") {
    console.log(JSON.stringify({ bridge: "not running" }));
    process.exit(0);
  }
  throw error;
}
const state = await callEndpoint(target, "snapshot");
const pending = state.collaborations
  .flatMap((c) => Object.values(c.tasks || {}))
  .filter(taskInFlight);
if (pending.length)
  throw new Error(
    "INSTALL_BLOCKED_ACTIVE_TASKS: wait for current work before updating",
  );
await callEndpoint(target, "shutdown", { preserve: true });
const until = Date.now() + 5000;
while (Date.now() < until) {
  try {
    process.kill(ping.pid, 0);
  } catch {
    console.log(
      JSON.stringify({ bridge: "preserved and stopped", pid: ping.pid }),
    );
    process.exit(0);
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
}
throw new Error(
  "INSTALL_BRIDGE_CLEANUP_PENDING: no application files were overwritten",
);
