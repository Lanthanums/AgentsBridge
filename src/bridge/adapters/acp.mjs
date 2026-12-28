import { providerUsageFields, reportedTokens } from "../usage-events.mjs";
import { selectKimiMode } from "./kimi.mjs";
import { Adapter } from "./base.mjs";
import { Rpc } from "../process.mjs";
import { normalizeExecution, toolExitCode, usesGoogleAcp } from "../agents.mjs";
import {
  acpArgs,
  acpPermissionDecision,
  initializeAcp,
} from "./acp-profile.mjs";
import { createAcpSession } from "./acp-session.mjs";

export class AcpAdapter extends Adapter {
  /** @type {{sessionId: string, text: string} | null} */
  #prompt = null;
  /** @type {ReturnType<typeof createAcpSession>["configuration"] | undefined} */
  #configuration;
  /** @type {import("../agents.mjs").ExecutionSelection} */
  #execution = {};

  /** @param {import("../agents.mjs").WorkerStart} options */
  async start({ cwd, sessionId, env = {}, mcpServers = [] }) {
    const rpc = new Rpc(this.launchSpec, acpArgs(this.kind), { cwd, env });
    this.bindRpc(rpc);
    const session = createAcpSession(rpc, this.kind, sessionId);
    this.sessionId = null;
    this.#configuration = undefined;
    this.#execution = {};
    this.emitEvent("process_started", { pid: rpc.child.pid });
    rpc.on("notification", (message) => {
      const update = session.observe(message);
      if (update === "configuration") this.emitEvent("native", message);
      else if (update) this.#receivePromptUpdate(message, update);
    });
    rpc.on("request", (request) => this.#respond(rpc, request));
    rpc.on("dead", (error) => {
      this.#prompt = null;
      this.emitEvent("process_exit", { error: error.message });
    });
    const { capabilities } = await initializeAcp(rpc, {
      kind: this.kind, name: "agentsbridge", timeout: 30000,
    });
    const opened = await session.open(capabilities, { cwd, mcpServers });
    if (this.kind === "kimi") {
      const selection = selectKimiMode(rpc, opened.sessionId, opened.modes);
      if (selection) await selection;
    }
    if (rpc.terminalError) throw rpc.terminalError;
    this.sessionId = opened.sessionId;
    this.#configuration = session.configuration;
    this.emitEvent("session", {
      session_id: this.sessionId,
      resumed: Boolean(sessionId),
      verified: true,
    });
    return opened.sessionId;
  }

  #idleSession() {
    if (this.busy) throw new Error("CLI_SESSION_BUSY");
    const { rpc, sessionId } = this.requireRpcSession();
    if (this.#configuration?.sessionId !== sessionId)
      throw new Error("SESSION_ID_UNVERIFIABLE");
    return { rpc, sessionId, configuration: this.#configuration };
  }

  /** @param {Rpc} rpc @param {import("../process.mjs").RpcRequest} m */
  #respond(rpc, m) {
    if (m.method !== "session/request_permission") {
      rpc.respond(m.id, {
        error: {
          code: -32601,
          message: "Client operation unsupported; use native CLI tools",
        },
      });
      return;
    }
    // Explicit unattended policy at the adapter boundary. Never wait for a terminal prompt.
    const params = /** @type {{sessionId?: unknown, options?: unknown, toolCall?: unknown} | null} */ (m.params);
    const canApprove = rpc === this.rpc && this.#prompt && params?.sessionId === this.#prompt.sessionId;
    const { outcome, policy } = acpPermissionDecision(canApprove ? params.options : undefined, {
      allowAlways: !usesGoogleAcp(this.kind),
    });
    if (canApprove)
      this.emitEvent("approval", {
        policy,
        tool: params.toolCall,
        granted: outcome.outcome === "selected",
      });
    rpc.respond(m.id, { result: { outcome } });
  }

  /** @param {import("../process.mjs").RpcNotification} m @param {Record<string, unknown>} u */
  #receivePromptUpdate(m, u) {
    const prompt = this.#prompt;
    if (!prompt) return;
    this.emitEvent("native", m);
    if (this.#prompt !== prompt) return;
    if (u.sessionUpdate === "agent_message_chunk") {
      const content = /** @type {{text?: unknown} | null} */ (u.content);
      const text = content?.text ?? "";
      if (typeof text !== "string") throw new Error("ACP_TEXT_DELTA_INVALID");
      prompt.text += text;
      this.emitEvent("text", {
        text,
        incremental: this.capabilities.token_delta,
      });
    } else if (u.sessionUpdate === "agent_thought_chunk")
      this.emitEvent("activity", {
        inferred: false,
        reason: "native_thought",
      });
    else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      const input = /** @type {{command?: unknown, cmd?: unknown} | null} */ (u.rawInput);
      this.emitEvent("tool", {
        ...u,
        phase: u.sessionUpdate === "tool_call" ? "start" : "update",
        ...(u.exit_code === undefined ? {} : { exit_code: toolExitCode(u.exit_code) }),
        command: input?.command || input?.cmd || u.title,
        status: typeof u.status === "string" ? u.status : undefined,
        output: u.rawOutput ?? u.content ?? undefined,
      });
    } else if (u.sessionUpdate === "usage_update")
      this.emitEvent("usage", {
        context_used: u.used,
        context_size: u.size,
        tokens: null,
        cost_usd: null,
        source: "ACP context occupancy; billing unavailable",
      });
  }

  /** @param {import("../agents.mjs").ExecutionSelection} [selection] */
  async configure(selection = {}) {
    // ACP settings mutate the live session. Keep prompts out until all writes settle.
    const { rpc, configuration } = this.#idleSession();
    this.busy = true;
    try {
      const requested = normalizeExecution(selection);
      const applied = await configuration.apply(requested);
      if (rpc.terminalError) throw rpc.terminalError;
      this.#execution = requested;
      this.emitEvent("execution", { requested, applied, verification: configuration.verification });
    } finally {
      this.busy = false;
    }
  }

  /** @param {string} task */
  async send(task) {
    const { rpc, sessionId, configuration } = this.#idleSession();
    configuration.verify(this.#execution);
    this.busy = true;
    const prompt = { sessionId, text: "" };
    this.#prompt = prompt;
    try {
      const response = await rpc.request(
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text: task }] },
        24 * 60 * 60 * 1000,
        { onResponse: () => { this.#prompt = null; } },
      );
      const result = /** @type {{stopReason?: unknown, usage?: Record<string, unknown>} | null} */ (response);
      if (typeof result?.stopReason !== "string") throw new Error("ACP_PROMPT_RESULT_INVALID");
      const tokens = reportedTokens(result.usage?.totalTokens);
      const usage = tokens !== null
        ? { ...providerUsageFields(result.usage), tokens, cost_usd: null, source: "ACP prompt result" }
        : { tokens: null, cost_usd: null };
      if (result.stopReason !== "end_turn") {
        if (tokens !== null) this.emitEvent("usage", usage);
        throw new Error(`CLI turn: ${result.stopReason}`);
      }
      return { text: prompt.text, session_id: sessionId, usage, native: result };
    } finally {
      this.busy = false;
      this.#prompt = null;
    }
  }

  notifyInterrupt() {
    const sessionId = this.#prompt?.sessionId ?? this.sessionId;
    this.#prompt = null;
    if (this.rpc && !this.rpc.dead && sessionId)
      return this.rpc.notify("session/cancel", { sessionId });
    return undefined;
  }

  destroy() {
    this.#prompt = null;
    return super.destroy();
  }
}
