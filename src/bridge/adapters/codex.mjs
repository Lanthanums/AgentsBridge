import { providerUsageFields, reportedTokens } from "../usage-events.mjs";
import { Adapter, VerifiedSelection } from "./base.mjs";
import { readCodexModels } from "./codex-models.mjs";
import { codexMessageIdentity, runCodexTurn } from "./codex-turn.mjs";
import { Rpc } from "../process.mjs";
import { normalizeExecution, toolExitCode } from "../agents.mjs";
import {
  codexServerArgs,
  openCodexThread,
  initializeCodex,
  isolatedCodexArgs,
} from "./codex-profile.mjs";

/**
 * @typedef {import("../agents.mjs").ExecutionSelection} ExecutionSelection
 * @typedef {import("../process.mjs").RpcNotification} Notice
 * @typedef {Record<string, unknown> & {totalTokens?: unknown}} NativeUsage
 * @typedef {{delta?: unknown, itemId?: unknown, item?: {type?: unknown, id?: unknown,
 *   command?: unknown, exitCode?: unknown, aggregatedOutput?: unknown},
 *   tokenUsage?: NativeUsage & {last?: NativeUsage, total?: NativeUsage}}} Update
 */

/** @param {Adapter["emitEvent"]} emit @param {string} sessionId */
function createCodexOutput(emit, sessionId) {
  let text = "";
  /** @type {import("../agents.mjs").WorkerPayloads["usage"]} */
  let usage = { tokens: null, cost_usd: null };
  return {
    /** @param {Notice} message */
    observe(message) {
      emit("native", message);
      const { method } = message;
      const { delta, item, itemId, tokenUsage } = /** @type {Update} */ (message.params);
      if (method === "item/agentMessage/delta" || method === "item/commandExecution/outputDelta") {
        if (typeof delta !== "string") throw new Error("CODEX_TEXT_DELTA_INVALID");
        if (method === "item/agentMessage/delta") {
          text += delta;
          emit("text", { text: delta, incremental: true });
        } else emit("tool_output", { toolCallId: itemId, text: delta });
      } else if ((method === "item/started" || method === "item/completed") && item?.type === "commandExecution") {
        const command = { toolCallId: item.id, title: item.command, command: item.command };
        if (method === "item/started") emit("tool", { ...command, phase: "start", status: "in_progress" });
        else emit("tool", {
          ...command,
          status: "completed",
          exit_code: toolExitCode(item.exitCode),
          output: item.aggregatedOutput ?? undefined,
        });
      } else if (method === "thread/tokenUsage/updated") {
        const last = tokenUsage?.last || tokenUsage;
        const total = reportedTokens(tokenUsage?.total?.totalTokens);
        usage = {
          ...providerUsageFields(last), tokens: reportedTokens(last?.totalTokens), cost_usd: null,
          ...(total !== null && { cumulative: { session_id: sessionId, tokens: total } }),
        };
        emit("usage", { ...usage, source: "Codex tokenUsage/last" });
      }
    },

    /** @param {import("./codex-turn.mjs").Completion["turn"]} turn */
    finish(turn) {
      if (turn.status !== "completed")
        throw new Error(`Codex ${turn.status}: ${JSON.stringify(turn.error)}`);
      const items = turn.items ?? [];
      if (!Array.isArray(items)) throw new Error("CODEX_TURN_ITEMS_INVALID");
      const messages = [];
      for (const item of /** @type {unknown[]} */ (items)) {
        if (!item || typeof item !== "object" || !("type" in item) || item.type !== "agentMessage") continue;
        const value = "text" in item ? item.text : undefined;
        if (value != null && typeof value !== "string") throw new Error("CODEX_MESSAGE_INVALID");
        messages.push(value ?? "");
      }
      return { text: messages.join("\n") || text, usage };
    },
  };
}

export class CodexAdapter extends Adapter {
  /** @type {Awaited<ReturnType<typeof readCodexModels>> | Promise<void> | undefined} */
  #models;
  /** @type {string | null | undefined} */
  #configuredModel;
  /** @type {VerifiedSelection<ExecutionSelection>} */
  #execution = new VerifiedSelection();
  /** @type {string | null} */
  turnId = null;

  /** @param {import("../discover.mjs").LaunchSpec} spec */
  constructor(spec) {
    super("codex", spec);
  }
  /** @param {import("../agents.mjs").WorkerStart} options */
  async start({ cwd, sessionId, env = {}, mcpServers = [] }) {
    const args = [...codexServerArgs, ...isolatedCodexArgs()];
    const rpc = new Rpc(this.launchSpec, args, { cwd, env });
    this.bindRpc(rpc);
    this.emitEvent("process_started", { pid: rpc.child.pid });
    /** @param {import("../process.mjs").RpcNotification | import("../process.mjs").RpcRequest} message */
    const observeNative = (message) => {
      const { threadId, turnId } = codexMessageIdentity(message);
      if (threadId && this.sessionId && threadId !== this.sessionId) return;
      if (!turnId) this.emitEvent("native", message);
    };
    rpc.on("notification", observeNative);
    rpc.on("request", (request) => {
      observeNative(request);
      // Explicit never-ask policy, including requests for a different thread.
      rpc.respond(request.id, {
        error: {
          code: -32000,
          message: "Unattended adapter disallows interactive request",
        },
      });
    });
    rpc.on("dead", (error) => {
      this.turnId = null;
      this.emitEvent("process_exit", { error: error.message });
    });
    await initializeCodex(rpc, { name: "agentsbridge", timeout: 30000 });
    const opened = await openCodexThread(rpc, { cwd, sessionId, mcpServers, timeout: 60000 });
    if (sessionId && opened.id !== sessionId)
      throw new Error(`RESUME_ID_MISMATCH expected=${sessionId} returned=${opened.id}`);
    this.sessionId = opened.id;
    this.#configuredModel = opened.model;
    this.emitEvent("session", {
      session_id: this.sessionId,
      resumed: Boolean(sessionId),
      verified: true,
    });
    return this.sessionId;
  }

  get execution() {
    return this.#execution.current;
  }

  /** @param {ExecutionSelection} [selection] */
  async configure(selection = {}) {
    const execution = normalizeExecution(selection);
    const commit = this.#execution.begin();
    if (Object.keys(execution).length) {
      if (!this.rpc) throw new Error("CLI_SESSION_CLOSED");
      this.#models ??= readCodexModels(this.rpc).then(
        (models) => { this.#models = models; },
        (error) => { this.#models = undefined; throw error; },
      );
      await this.#models;
      this.#turnExecution(execution);
    }
    commit(execution);
  }

  /** @param {ExecutionSelection} execution */
  #turnExecution(execution) {
    if (this.rpc?.terminalError) throw this.rpc.terminalError;
    if (!Object.keys(execution).length) return execution;
    const models = this.#models;
    if (!Array.isArray(models)) throw new Error("CODEX_EXECUTION_UNVERIFIED");
    const expectedModel = execution.model || this.#configuredModel;
    const model = expectedModel
      ? models.find((entry) => entry.id === expectedModel)
      : models.find((entry) => entry.is_default);
    if (!model) throw new Error(`UNSUPPORTED_MODEL: ${expectedModel}`);
    if (
      execution.reasoning_effort &&
      !model.efforts.includes(execution.reasoning_effort)
    )
      throw new Error(`UNSUPPORTED_REASONING_EFFORT: ${execution.reasoning_effort}`);
    // A legacy thread response can omit the configured model. Send the directory
    // default in that case so the effort is applied to the model we checked.
    return expectedModel ? execution : { ...execution, model: model.id };
  }

  /** @param {string} task */
  async send(task) {
    if (this.busy) throw new Error("CLI_SESSION_BUSY");
    const { rpc, sessionId } = this.requireRpcSession();
    const requested = { ...this.#execution.current };
    const output = createCodexOutput(this.emitEvent.bind(this), sessionId);
    this.busy = true;
    this.turnId = null;
    try {
      const applied = this.#turnExecution(requested);
      const { turn } = await runCodexTurn(
        rpc,
        {
          threadId: sessionId,
          input: [{ type: "text", text: task }],
          approvalPolicy: "never",
          ...(applied.model ? { model: applied.model } : {}),
          ...(applied.reasoning_effort
            ? { effort: applied.reasoning_effort }
            : {}),
        },
        {
          requestTimeout: 60000,
          onUpdate: (message) => {
            if (message.method === "turn/completed") this.turnId = null;
            output.observe(message);
          },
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
      const { text, usage } = output.finish(turn);
      return { text, session_id: sessionId, usage };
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
    return undefined;
  }
}
