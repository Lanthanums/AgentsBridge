import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { Adapter } from "./base.mjs";
import { readCodexModels } from "./codex-models.mjs";
import { codexMessageTurnId, runCodexTurn } from "./codex-turn.mjs";
import { Rpc } from "../process.mjs";
import { normalizeExecution } from "../agents.mjs";
import { readAppManifest } from "../version.mjs";

export function isolatedCodexArgs() {
  const file = join(homedir(), ".codex/config.toml");
  const names = existsSync(file)
    ? [
        ...readFileSync(file, "utf8").matchAll(
          /^\[mcp_servers\.([^\.\]]+)\]/gm,
        ),
      ].map((m) => m[1])
    : [];
  return names.flatMap((n) => ["-c", `mcp_servers.${n}.enabled=false`]);
}

export class CodexAdapter extends Adapter {
  #models;
  #configuredModel;
  #configurationAttempt = 0;
  #appliedConfiguration = 0;

  constructor(spec) {
    super("codex", spec, {
      persistent: true,
      interrupt: "protocol_and_tree",
      token_delta: true,
    });
  }
  async start({ cwd, sessionId, env = {}, mcpServers = [] }) {
    this.cwd = cwd;
    const args = ["app-server", "--stdio", ...isolatedCodexArgs()];
    this.rpc = new Rpc(this.launchSpec, args, { cwd, env });
    this.emitEvent("process_started", { pid: this.rpc.child.pid });
    this.rpc.on("message", (m) => {
      const p = m.params || {};
      if (p.threadId && this.sessionId && p.threadId !== this.sessionId) return;
      if (!codexMessageTurnId(m)) this.emitEvent("native", m);
      if (m.id !== undefined) {
        // Explicit never-ask policy; unexpected prompts fail closed.
        this.rpc.respond(m.id, {
          error: {
            code: -32000,
            message: "Unattended adapter disallows interactive request",
          },
        });
      }
    });
    this.rpc.on("dead", (error) => {
      this.turnId = null;
      this.emitEvent("process_exit", { error: error.message });
    });
    await this.rpc.request(
      "initialize",
      {
        clientInfo: { name: "agentsbridge", version: readAppManifest().version },
        capabilities: { experimentalApi: true },
      },
      30000,
    );
    await this.rpc.notify("initialized");
    const config = Object.fromEntries(
      mcpServers.map((s) => [
        `mcp_servers.${s.name}`,
        {
          command: s.command,
          args: s.args,
          env: Object.fromEntries(s.env.map((x) => [x.name, x.value])),
          enabled: true,
        },
      ]),
    );
    const s = await this.rpc.request(
      sessionId ? "thread/resume" : "thread/start",
      {
        ...(sessionId ? { threadId: sessionId } : {}),
        cwd,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        config,
      },
      60000,
    );
    if (sessionId && s.thread.id !== sessionId)
      throw new Error(
        `RESUME_ID_MISMATCH expected=${sessionId} returned=${s.thread.id}`,
      );
    this.sessionId = s.thread.id;
    this.#configuredModel = s.model || s.thread.model;
    this.emitEvent("session", {
      session_id: this.sessionId,
      resumed: Boolean(sessionId),
      verified: true,
    });
    return this.sessionId;
  }
  async configure(execution = {}) {
    execution = normalizeExecution(execution);
    const attempt = ++this.#configurationAttempt;
    if (Object.keys(execution).length) {
      this.#models ??= readCodexModels(this.rpc).then(
        (models) => { this.#models = models; },
        (error) => { this.#models = undefined; throw error; },
      );
      await this.#models;
      this.#turnExecution(execution);
    }
    if (attempt > this.#appliedConfiguration) {
      this.#appliedConfiguration = attempt;
      this.execution = execution;
    }
  }

  #turnExecution(execution) {
    if (this.rpc.terminalError) throw this.rpc.terminalError;
    if (!Object.keys(execution).length) return execution;
    const models = this.#models;
    if (!Array.isArray(models)) throw new Error("CODEX_EXECUTION_UNVERIFIED");
    const expectedModel = execution.model || this.#configuredModel;
    const model = expectedModel
      ? models.find((entry) => entry.model === expectedModel)
      : models.find((entry) => entry.isDefault);
    if (!model) throw new Error(`UNSUPPORTED_MODEL: ${expectedModel}`);
    if (
      execution.reasoning_effort &&
      !model.supportedReasoningEfforts?.some(
        (effort) => effort.reasoningEffort === execution.reasoning_effort,
      )
    )
      throw new Error(`UNSUPPORTED_REASONING_EFFORT: ${execution.reasoning_effort}`);
    // A legacy thread response can omit the configured model. Send the directory
    // default in that case so the effort is applied to the model we checked.
    return expectedModel ? execution : { ...execution, model: model.model };
  }

  async send(task) {
    if (this.busy) throw new Error("CLI_SESSION_BUSY");
    this.busy = true;
    this.turnId = null;
    const requested = { ...this.execution };
    let usage;
    let text = "";
    const onUpdate = (message) => {
      const { method, params } = message;
      if (method === "turn/completed") this.turnId = null;
      this.emitEvent("native", message);
      if (method === "item/agentMessage/delta") {
        text += params.delta;
        this.emitEvent("text", { text: params.delta, incremental: true });
      }
      if (method === "item/started" && params.item?.type === "commandExecution")
        this.emitEvent("tool", {
          toolCallId: params.item.id,
          title: params.item.command,
          command: params.item.command,
          status: "in_progress",
        });
      if (method === "item/completed" && params.item?.type === "commandExecution")
        this.emitEvent("tool", {
          toolCallId: params.item.id,
          title: params.item.command,
          command: params.item.command,
          status: "completed",
          exit_code: params.item.exitCode,
          output: params.item.aggregatedOutput ?? undefined,
        });
      if (method === "item/commandExecution/outputDelta")
        this.emitEvent("tool_output", { toolCallId: params.itemId, text: params.delta });
      if (method === "thread/tokenUsage/updated") {
        usage = params.tokenUsage?.last || params.tokenUsage;
        this.emitEvent("usage", {
          ...usage,
          tokens: usage?.totalTokens,
          cost_usd: null,
          source: "Codex tokenUsage/last",
        });
      }
    };
    try {
      const applied = this.#turnExecution(requested);
      const { turn } = await runCodexTurn(
        this.rpc,
        {
          threadId: this.sessionId,
          input: [{ type: "text", text: task }],
          approvalPolicy: "never",
          ...(applied.model ? { model: applied.model } : {}),
          ...(applied.reasoning_effort
            ? { effort: applied.reasoning_effort }
            : {}),
        },
        {
          requestTimeout: 60000,
          onUpdate,
          onStarted: (turnId, active) => {
            this.turnId = active ? turnId : null;
            if (applied.model) this.#configuredModel = applied.model;
            if (Object.keys(applied).length)
              this.emitEvent("execution", {
                requested,
                applied,
                verification: "Codex turn/start parameters",
              });
          },
        },
      );
      if (turn.status !== "completed")
        throw new Error(`Codex ${turn.status}: ${JSON.stringify(turn.error)}`);
      text =
        turn.items
          ?.filter((i) => i.type === "agentMessage")
          .map((i) => i.text)
          .join("\n") || text;
      return {
        text,
        session_id: this.sessionId,
        usage: {
          ...usage,
          tokens: usage?.totalTokens ?? null,
          cost_usd: null,
        },
      };
    } finally {
      this.busy = false;
      this.turnId = null;
    }
  }
  notifyInterrupt() {
    if (this.rpc && !this.rpc.dead && this.turnId)
      return this.rpc.request(
        "turn/interrupt",
        { threadId: this.sessionId, turnId: this.turnId },
        1000,
      );
  }
}
