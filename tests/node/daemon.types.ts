import { startDaemon } from "../../src/bridge/daemon.mjs";
import type { BridgeEndpoint } from "../../src/bridge/paths.mjs";

const daemon = await startDaemon({
  home: "fixture",
  port: 0,
  engineOptions: { quietMs: 300, ui: ({ id }) => id.toUpperCase() },
});
const release: Promise<void> = daemon.released;
const round = daemon.engine.get("round");
const endpoint: BridgeEndpoint = daemon.issueWorkerEndpoint(round, { to: "kimi", epoch: round.epoch, hop: 1 });
endpoint.url.toUpperCase();
await daemon.close({ preserve: true });
await release;
// @ts-expect-error A pipe name cannot be used as a port.
startDaemon({ port: "daemon" });
// @ts-expect-error Only the daemon may bind workers to the endpoint it publishes.
startDaemon({ engineOptions: { issueWorkerEndpoint: () => endpoint } });
// @ts-expect-error Each grant requires a known epoch, agent and hop.
daemon.issueWorkerEndpoint(round, { to: "kimi", epoch: round.epoch });
// @ts-expect-error Shutdown accepts an explicit boolean.
daemon.close({ preserve: "false" });
// @ts-expect-error Callers cannot publish a fake release signal.
daemon.released.resolve();
