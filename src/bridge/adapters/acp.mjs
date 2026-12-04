import { Adapter } from "./base.mjs";
import { Rpc } from "../process.mjs";
import { normalizeExecution, usesGoogleAcp } from "../agents.mjs";
import {
  acpArgs,
  createAcpConfiguration,
  hasAcpSession,
  initializeAcp,
} from "./acp-profile.mjs";

export class AcpAdapter extends Adapter {
  #receivePromptText = null;
  #configuration;
  #execution = {};

  async start({ cwd, sessionId, env = {}, mcpServers = [] } = {}) {
    this.cwd = cwd;
    const google = usesGoogleAcp(this.kind);
    let restoring = google && Boolean(sessionId);
    let expected = sessionId;
    let lastIdentity, identityFailure, wakeIdentityWait;
    const rpc = new Rpc(this.launchSpec, acpArgs(this.kind), { cwd, env });
    this.rpc = rpc;
    const configuration = createAcpConfiguration(rpc, this.kind);
    this.#configuration = configuration;
    this.#execution = {};
    this.emitEvent("process_started", { pid: rpc.child.pid });
    rpc.on("message", (m) => {
      if (m.method === "session/update") {
        const id = m.params.sessionId;
        lastIdentity = id;
        wakeIdentityWait?.();
        if (expected && id !== expected) {
          identityFailure = new Error(`RESUME_ID_MISMATCH expected=${expected} returned=${id}`);
          rpc.invalidate(identityFailure);
          return;
        }
        const configurationUpdated = configuration.observe(m);
        if (restoring) return;
        const u = m.params.update;
        if (configurationUpdated) {
          this.emitEvent("native", m);
          return;
        }
        if (!this.#receivePromptText) return;
        this.emitEvent("native", m);
        if (!this.#receivePromptText) return;
        if (u.sessionUpdate === "agent_message_chunk") {
          const text = u.content?.text || "";
          this.#receivePromptText(text);
          this.emitEvent("text", {
            text,
            incremental: this.kind !== "dsh",
          });
        } else if (u.sessionUpdate === "agent_thought_chunk")
          this.emitEvent("activity", {
            inferred: false,
            reason: "native_thought",
          });
        else if (["tool_call", "tool_call_update"].includes(u.sessionUpdate))
          this.emitEvent("tool", {
            ...u,
            command: u.rawInput?.command || u.rawInput?.cmd || u.title,
            status: u.status ?? undefined,
            output: u.rawOutput ?? u.content ?? undefined,
          });
        else if (u.sessionUpdate === "usage_update")
          this.emitEvent("usage", {
            context_used: u.used,
            context_size: u.size,
            tokens: null,
            cost_usd: null,
            source: "ACP context occupancy; billing unavailable",
          });
      }
      if (m.id !== undefined && m.method === "session/request_permission") {
        // Explicit unattended policy at the adapter boundary. Never wait for a terminal prompt.
        const canApprove = this.#receivePromptText && m.params?.sessionId === this.sessionId;
        const option = canApprove && (
          m.params.options?.find((o) => o.kind === "allow_once") ||
          (!google && m.params.options?.find((o) => o.kind === "allow_always"))
        );
        if (canApprove)
          this.emitEvent("approval", {
            policy: "allow_once",
            tool: m.params.toolCall,
            granted: Boolean(option),
          });
        rpc.respond(m.id, {
          result: {
            outcome: option
              ? { outcome: "selected", optionId: option.optionId }
              : { outcome: "cancelled" },
          },
        });
      } else if (m.id !== undefined && m.method !== "session/update")
        rpc.respond(m.id, {
          error: {
            code: -32601,
            message: "Client operation unsupported; use native CLI tools",
          },
        });
    });
    rpc.on("dead", (error) => {
      this.#receivePromptText = null;
      wakeIdentityWait?.();
      this.emitEvent("process_exit", { error: error.message });
    });
    const init = await initializeAcp(rpc, this.kind, "agentsbridge", 30000);
    this.nativeCapabilities = init.agentCapabilities;
    let s;
    if (sessionId) {
      const resume = init.agentCapabilities?.sessionCapabilities?.resume;
      if (!resume && !(google && init.agentCapabilities?.loadSession))
        throw new Error("RESUME_NOT_PROBED");
      if (
        (!google || init.agentCapabilities?.sessionCapabilities?.list) &&
        !(await hasAcpSession(rpc, cwd, sessionId))
      )
        throw new Error(`RESUME_NOT_FOUND: ${sessionId}`);
      s = await configuration.open(
        resume ? "session/resume" : "session/load",
        { sessionId, cwd, mcpServers },
        30000,
      );
      if (identityFailure) throw identityFailure;
      if (s.sessionId && s.sessionId !== sessionId)
        throw new Error(`RESUME_ID_MISMATCH: ${s.sessionId}`);
      if (google && s.sessionId === sessionId) lastIdentity = sessionId;
      // These ACP implementations omit id in resume responses: a config round trip
      // produces a session-tagged update, without paying for a model turn.
      const option =
        lastIdentity !== sessionId &&
        configuration.options.find(
          (o) =>
            ["reasoning_effort", "thinking", "mode"].includes(o.id) ||
            (google && o.category === "mode"),
        );
      if (option) await configuration.confirmSession(option);
      if (this.kind === "dsh" && lastIdentity !== sessionId) {
        // DSH omits id and emits no config acknowledgement. Validate an actual
        // session-tagged response to a bounded, tool-free identity turn.
        await rpc.request(
          "session/prompt",
          {
            sessionId,
            prompt: [
              {
                type: "text",
                text: "Transport identity verification only. Reply exactly SESSION_ID_CHECK. Do not use tools, delegate, or perform any other work.",
              },
            ],
          },
          60000,
        );
      }
      if (!identityFailure && lastIdentity !== sessionId && !rpc.dead) {
        const { promise, resolve } = Promise.withResolvers();
        wakeIdentityWait = resolve;
        const timer = setTimeout(resolve, 3000);
        try {
          await promise;
        } finally {
          wakeIdentityWait = undefined;
          clearTimeout(timer);
        }
      }
      if (identityFailure) throw identityFailure;
      const providerExit = rpc.terminalError;
      if (providerExit || lastIdentity !== sessionId)
        throw new Error(
          `RESUME_ID_UNVERIFIABLE: ${providerExit?.message || "no session-tagged acknowledgement"}`,
          { cause: providerExit },
        );
      this.sessionId = sessionId;
      restoring = false;
    } else {
      s = await configuration.open("session/new", { cwd, mcpServers }, 30000, (id) => { expected = id; });
      if (typeof s.sessionId !== "string" || !s.sessionId)
        throw new Error("SESSION_ID_UNVERIFIABLE");
      this.sessionId = s.sessionId;
    }
    if (
      this.kind === "kimi" &&
      s.modes?.availableModes?.some((m) => m.id === "yolo")
    )
      await rpc.request("session/set_mode", {
        sessionId: this.sessionId,
        modeId: "yolo",
      });
    if (identityFailure) throw identityFailure;
    if (rpc.terminalError) throw rpc.terminalError;
    this.emitEvent("session", {
      session_id: this.sessionId,
      resumed: Boolean(sessionId),
      verified: true,
    });
    return this.sessionId;
  }
  async configure(execution = {}) {
    execution = normalizeExecution(execution);
    const applied = await this.#configuration.apply(execution);
    if (this.rpc.terminalError) throw this.rpc.terminalError;
    this.#execution = execution;
    this.emitEvent("execution", {
      requested: execution,
      applied,
      verification: this.#configuration.verification,
    });
  }
  async send(task) {
    if (this.busy) throw new Error("CLI_SESSION_BUSY");
    if (this.rpc?.terminalError) throw this.rpc.terminalError;
    this.#configuration?.verify(this.#execution);
    this.busy = true;
    let text = "";
    this.#receivePromptText = (chunk) => { text += chunk; };
    try {
      const result = await this.rpc.request(
        "session/prompt",
        { sessionId: this.sessionId, prompt: [{ type: "text", text: task }] },
        24 * 60 * 60 * 1000,
        { onResponse: () => { this.#receivePromptText = null; } },
      );
      if (result.stopReason !== "end_turn")
        throw new Error(`CLI turn: ${result.stopReason}`);
      const tokens = result.usage?.totalTokens;
      return {
        text,
        session_id: this.sessionId,
        usage:
          Number.isSafeInteger(tokens) && tokens >= 0
            ? {
                ...result.usage,
                tokens,
                cost_usd: null,
                source: "ACP prompt result",
              }
            : { tokens: null, cost_usd: null },
        native: result,
      };
    } finally {
      this.busy = false;
      this.#receivePromptText = null;
    }
  }
  notifyInterrupt() {
    this.#receivePromptText = null;
    if (this.rpc && !this.rpc.dead && this.sessionId)
      return this.rpc.notify("session/cancel", { sessionId: this.sessionId });
  }

  destroy() {
    this.#receivePromptText = null;
    return super.destroy();
  }
}
