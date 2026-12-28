import { createServer } from "node:http";
import { listenLoopback } from "../../src/bridge/loopback.mjs";

// Fetch fixtures use the bridge's port policy. Release even an unfinished
// stream before the test file gives up its workspace.
export async function fixtureHttpUrl(t, handle) {
  const server = createServer(handle);
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return listenLoopback(server);
}
