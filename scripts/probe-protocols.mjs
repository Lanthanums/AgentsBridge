import { verificationOptions } from "./verification-options.mjs";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { verificationError } from "./verification-run.mjs";
import { asError } from "../src/bridge/system-errors.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { cliKinds, unavailableCliError } from "../src/bridge/discover.mjs";
import { Rpc } from "../src/bridge/process.mjs";
import { requireNativeSessionId } from "../src/bridge/agents.mjs";
import { acpArgs, acpPermissionDecision, initializeAcp } from "../src/bridge/adapters/acp-profile.mjs";
import {
  codexServerArgs,
  openCodexThread,
  initializeCodex,
} from "../src/bridge/adapters/codex-profile.mjs";
import { runCodexTurn } from "../src/bridge/adapters/codex-turn.mjs";
import { withProbeRecord, createProbeDiscovery } from "./cli-probe-run.mjs";

/**
 * @typedef {{kind: import("./cli-probe-run.mjs").ProbeKind,
 *   initialize?: unknown, session?: unknown, sessionId?: string, turn?: unknown,
 *   resumedId?: string, resumeMatch?: boolean, capabilities?: unknown,
 *   stderr?: string[], error?: string, cleanup_error?: string}} ProtocolEvidence
 */

const clientInfo = Object.freeze({ name: "agentsbridge_probe", version: "1.0.0", timeout: 20000 });

// Store each observation before attempting the next interaction. A partial
// report is useful even when a later request or cleanup fails.
/**
 * @param {Rpc} rpc @param {ProtocolEvidence} result @param {boolean} live
 * @param {import("./cli-probe-run.mjs").ProbeContext} probe
 */
async function inspectProtocol(rpc, result, live, { cwd, assertCurrent }) {
  /** @type {string | undefined} */
  let activeSession;
  rpc.on("request", (message) => {
    if (message.method !== "session/request_permission") return;
    const params = isJsonObject(message.params) ? message.params : undefined;
    // Legacy diagnostics may omit the id. Only one prompt can be active
    // here, and an explicit id must always match it.
    const current = activeSession !== undefined &&
      (params?.sessionId === undefined || params.sessionId === activeSession);
    if (current) assertCurrent();
    const { outcome } = acpPermissionDecision(current ? params?.options : undefined);
    rpc.respond(message.id, { result: { outcome } });
  });

  if (result.kind === "codex") {
    await initializeCodex(rpc, {
      ...clientInfo,
      onResponse: (init) => { result.initialize = init; },
    });
    assertCurrent();
    const { id } = await openCodexThread(rpc, { cwd });
    result.sessionId = id;
    if (live) {
      assertCurrent();
      result.turn = await runCodexTurn(rpc, {
        threadId: id,
        input: [{
          type: "text",
          text: "Bounded capability probe. Do not use tools or delegate. Reply exactly PROTOCOL_OK.",
        }],
        approvalPolicy: "never",
      }, { completionTimeout: 90000 });
    }
    assertCurrent();
    const resumed = await openCodexThread(rpc, { cwd, sessionId: id });
    result.resumedId = resumed.id;
    result.resumeMatch = resumed.id === id;
    return;
  }

  const { initialization } = await initializeAcp(rpc, clientInfo);
  result.initialize = initialization;
  assertCurrent();
  const session = await rpc.request("session/new", { cwd, mcpServers: [] }, 30000);
  result.session = session;
  result.sessionId = requireNativeSessionId(isJsonObject(session) ? session.sessionId : undefined);
  if (live) {
    assertCurrent();
    activeSession = result.sessionId;
    try {
      result.turn = await rpc.request("session/prompt", {
        sessionId: result.sessionId,
        prompt: [{
          type: "text",
          text: "Bounded capability probe. Do not delegate or use tools. Reply exactly PROTOCOL_OK.",
        }],
      }, 90000, {
        // Close before any later permission request in the same chunk.
        onResponse: () => { activeSession = undefined; },
      });
    } finally {
      activeSession = undefined;
    }
  }
  // Raw ACP declarations are not resume evidence. The adapter verification
  // exercises a real restart and checks the restored identity and response.
  result.capabilities = initialization.agentCapabilities;
}

if (isDirectRun(import.meta)) {
  const { selected, live } = verificationOptions({
    allowed: cliKinds, defaults: ["codex", "dsh", "kimi"], allowLive: true,
  });
  const discover = createProbeDiscovery();
  for (const kind of selected) {
    await withProbeRecord(kind, "protocol", async (record) => {
      const probe = discover(record.assertCurrent);
      const spec = probe.specs[kind];
      /** @type {ProtocolEvidence} */
      const result = { kind };
      let rpc, cleanupFailure;
      try {
        if (!spec.available) throw unavailableCliError(spec.command ? kind : undefined);
        rpc = new Rpc(
          spec,
          kind === "codex"
            ? codexServerArgs
            // Optional exploratory runs keep the generic profile.
            : acpArgs(kind === "dsh" || kind === "kimi" ? kind : undefined),
          { cwd: probe.cwd },
        );
        rpc.on("raw", record.append);
        await inspectProtocol(rpc, result, live, probe);
        probe.assertCurrent();
      } catch (e) {
        result.error = verificationError(e);
        // No executable or a failed launch ends the run. An installation
        // with a configured launcher but missing files is a diagnostic result,
        // just as when its child previously exited before sending a frame.
        if (!rpc && (spec.available || !spec.command)) throw e;
        if (!rpc) result.stderr = [];
        console.log(`${kind}: ${result.error}`);
      } finally {
        if (rpc) {
          try {
            await rpc.destroy();
          } catch (error) {
            cleanupFailure = asError(error, "PROBE_CLEANUP_FAILED");
            result.cleanup_error = cleanupFailure.message;
          }
          result.stderr = rpc.stderr;
        }
        if (result.error === undefined && !cleanupFailure) probe.assertCurrent();
        record.finish(result);
      }
      console.log(JSON.stringify(result));
      if (cleanupFailure) throw cleanupFailure;
    });
  }
}
