import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { discover } from "../src/bridge/discover.mjs";
import { Rpc } from "../src/bridge/process.mjs";
import { runCodexTurn } from "../src/bridge/adapters/codex-turn.mjs";
import { cliProbeOutput as dir, cliProbeWorkspace as cwd } from "./cli-probe-paths.mjs";
mkdirSync(dir, { recursive: true });
mkdirSync(cwd, { recursive: true });
const selected = process.argv
  .find((x) => x.startsWith("--agents="))
  ?.split("=")[1]
  .split(",") || ["codex", "dsh", "kimi"];
const specs = discover({ cwd });
for (const kind of selected) {
  const events = [];
  const rpc = new Rpc(
    specs[kind],
    kind === "codex"
      ? ["app-server", "--stdio"]
      : kind === "dsh"
        ? ["--profile", "acp"]
        : ["--auto", "acp"],
    { cwd },
  );
  const record = (m) => {
    events.push({ at: new Date().toISOString(), event: m });
    writeFileSync(
      join(dir, `${kind}-protocol.jsonl`),
      events.map((x) => JSON.stringify(x.event)).join("\n") + "\n",
    );
  };
  rpc.on("raw", record);
  rpc.on("message", (m) => {
    if (m.id !== undefined && m.method === "session/request_permission") {
      const option = m.params.options.find((x) => x.kind === "allow_once");
      rpc.respond(m.id, {
        result: {
          outcome: option
            ? { outcome: "selected", optionId: option.optionId }
            : { outcome: "cancelled" },
        },
      });
    }
  });
  const result = { kind };
  let cleanupFailure;
  try {
    const init = await rpc.request(
      "initialize",
      kind === "codex"
        ? {
            clientInfo: { name: "agentsbridge_probe", version: "1.0.0" },
            capabilities: { experimentalApi: true },
          }
        : {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: "agentsbridge_probe", version: "1.0.0" },
          },
      20000,
    );
    result.initialize = init;
    if (kind === "codex") {
      await rpc.notify("initialized");
      const s = await rpc.request("thread/start", {
        cwd,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
      });
      result.sessionId = s.thread.id;
      if (process.argv.includes("--live")) {
        result.turn = await runCodexTurn(rpc, {
          threadId: s.thread.id,
          input: [
            {
              type: "text",
              text: "Bounded capability probe. Do not use tools or delegate. Reply exactly PROTOCOL_OK.",
            },
          ],
          approvalPolicy: "never",
        }, { completionTimeout: 90000 });
      }
      const resumed = await rpc.request("thread/resume", {
        threadId: s.thread.id,
        cwd,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
      });
      result.resumedId = resumed.thread.id;
      result.resumeMatch = result.resumedId === result.sessionId;
    } else {
      const s = await rpc.request(
        "session/new",
        { cwd, mcpServers: [] },
        30000,
      );
      result.session = s;
      result.sessionId = s.sessionId;
      if (process.argv.includes("--live"))
        result.turn = await rpc.request(
          "session/prompt",
          {
            sessionId: s.sessionId,
            prompt: [
              {
                type: "text",
                text: "Bounded capability probe. Do not delegate or use tools. Reply exactly PROTOCOL_OK.",
              },
            ],
          },
          90000,
        );
      // ACP resume/load methods can return no id. Require session/update identity and list presence as well.
      result.capabilities = init.agentCapabilities;
    }
  } catch (e) {
    result.error = e.message;
    console.log(`${kind}: ${e.message}`);
  } finally {
    try {
      await rpc.destroy();
    } catch (error) {
      cleanupFailure = error;
      result.cleanup_error = error.message;
    }
    result.stderr = rpc.stderr;
  }
  writeFileSync(
    join(dir, `${kind}-protocol.json`),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
  if (cleanupFailure) throw cleanupFailure;
}
