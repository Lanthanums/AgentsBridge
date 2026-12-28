import { startDaemon } from "../../src/bridge/daemon.mjs";

// Register cleanup before the caller seeds any state or makes a request.
// Tests that control restart, preservation or close errors own their lifecycle.
export async function fixtureDaemon(t, home, { ui = async () => {}, ...options } = {}) {
  if (!home) throw new Error("A daemon fixture needs an isolated home");
  let daemon;
  t.after(() => daemon?.close());
  daemon = await startDaemon({ home, engineOptions: { ...options, ui } });
  return daemon;
}
