import { spawn } from "node:child_process";
import { node, bridgeScript, projectRoot } from "../shared.mjs";
import { Rpc } from "../../src/bridge/process.mjs";
const r = new Rpc(
  { command: node, args: [bridgeScript], available: true },
  [],
  { cwd: projectRoot, env: { AGENTSBRIDGE_AGENT: "codex" } },
);
try {
  const initialized = await r.request("initialize", {
    protocolVersion: "2024-11-05",
    clientInfo: { name: "codex-harness-smoke", version: "1.0" },
    capabilities: {},
  });
  await r.notify("notifications/initialized");
  const { tools } = await r.request("tools/list");
  for (const n of [
    "mesh_send",
    "mesh_check",
    "mesh_deliver",
    "mesh_progress",
    "mesh_complete",
  ])
    if (!tools.some((t) => t.name === n)) throw new Error(`Missing ${n}`);
  const status = await r.request("tools/call", {
    name: "mesh_status",
    arguments: {},
  });
  if (status.isError) throw new Error(JSON.stringify(status));
  console.log(
    JSON.stringify(
      {
        ok: true,
        server: initialized.serverInfo,
        tools: tools.map((t) => t.name),
        status: "CLI discovery returned",
        fallback:
          "adapter observation and local UI remain available if MCP fails",
      },
      null,
      2,
    ),
  );
} finally {
  await r.destroy();
}
