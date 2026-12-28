import { isDirectRun } from "../../src/bridge/entrypoint.mjs";
import { existingSessionEnvironment, inspectMesh, printReport, reportFailure } from "../mesh-smoke.mjs";
import { projectRoot } from "../../src/bridge/discover.mjs";
import { SmokeRpc } from "../smoke-rpc.mjs";

if (isDirectRun(import.meta)) {
  try {
    const env = existingSessionEnvironment("codex");
    const client = new SmokeRpc(process.execPath, { cwd: projectRoot, env });
    const { initialized, names } = await inspectMesh(client, "codex");
    printReport({
      ok: true,
      server: initialized.serverInfo,
      tools: names,
      status: "CLI discovery returned",
      fallback: "adapter observation and local UI remain available if MCP fails",
    });
  } catch (error) {
    reportFailure(error);
  }
}
