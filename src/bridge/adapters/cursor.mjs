import { Adapter } from "./base.mjs";
import { launchCursorTurn } from "./cursor-turn.mjs";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createModelCatalog } from "../execution-options.mjs";
import { resolveCursorExecution } from "../cursor-models.mjs";
import { normalizeExecution } from "../agents.mjs";
export function bulkGrokExecution(models) {
  const families = models
    .filter((model) => /^(?:cursor-)?grok-\d+(?:\.\d+)*$/i.test(model.id))
    .sort((left, right) =>
      right.id
        .replace(/^cursor-/, "")
        .localeCompare(left.id.replace(/^cursor-/, ""), "en", {
          numeric: true,
        }),
    );
  for (const effort of ["none", "minimal", "low"]) {
    const match = families.find((model) => model.variants[effort]);
    if (match) return { model: match.id, reasoning_effort: effort };
  }
  throw new Error(
    "CURSOR_LOW_EFFORT_GROK_UNAVAILABLE: choose an explicit model or use another worker",
  );
}
export class CursorAdapter extends Adapter {
  #modelCatalog;
  #lifetime = new AbortController();
  #catalogRead;
  #catalogCleanupFailure;
  #configuration;
  #turn;

  constructor(spec, { model, modelCatalog = createModelCatalog() } = {}) {
    super("cursor", spec, {
      persistent: false,
      interrupt: "tree",
      token_delta: true,
      probed: false,
    });
    if (model) this.#configuration = { model };
    this.#modelCatalog = modelCatalog;
  }

  get acceptsMcpBinding() {
    return this.#turn?.active ?? false;
  }

  get child() {
    return this.#turn?.child;
  }
  async configure(execution = {}, { routing } = {}) {
    const { signal } = this.#lifetime;
    signal.throwIfAborted();
    execution = normalizeExecution(execution);
    const bulkDefault =
      routing?.selected === "cursor" && !Object.keys(execution).length;
    if (!bulkDefault && !Object.keys(execution).length) {
      this.#configuration = undefined;
      return;
    }
    if (!bulkDefault && !execution.model)
      throw new Error("MODEL_REQUIRED_FOR_CURSOR_EFFORT");
    const read = this.#modelCatalog.query({
      to: "cursor",
      cwd: this.cwd,
      specs: { cursor: this.spec },
    }, {
      signal,
      onCleanupFailure: (failure) => { this.#catalogCleanupFailure = failure; },
    });
    this.#catalogRead = read;
    try {
      const catalog = await read;
      signal.throwIfAborted();
      if (bulkDefault) execution = bulkGrokExecution(catalog.models);
      this.#configuration = {
        model: resolveCursorExecution(catalog.models, execution),
        requested: execution,
      };
    } finally {
      if (this.#catalogRead === read) this.#catalogRead = undefined;
    }
  }

  async destroy() {
    const [catalog, native] = await Promise.allSettled([
      this.#disposeCatalogRead(),
      super.destroy(),
    ]);
    if (native.status === "rejected") throw native.reason;
    if (catalog.status === "rejected") throw catalog.reason;
  }

  async #disposeCatalogRead() {
    const read = this.#catalogRead;
    this.#lifetime.abort();
    if (this.#catalogCleanupFailure) {
      await this.#catalogCleanupFailure.retry();
      this.#catalogCleanupFailure = undefined;
      return;
    }
    try {
      await read;
    } catch {
      if (this.#catalogCleanupFailure) throw this.#catalogCleanupFailure.error;
    }
  }
  async start(options) {
    if (options.sessionId) {
      const root = join(
        process.env.CURSOR_CONFIG_DIR || join(homedir(), ".cursor"),
        "chats",
      );
      if (
        !existsSync(root) ||
        !readdirSync(root).some((dir) =>
          existsSync(join(root, dir, options.sessionId, "store.db")),
        )
      )
        throw new Error(`RESUME_NOT_FOUND: ${options.sessionId}`);
    }
    this.cwd = options.cwd;
    this.sessionId = options.sessionId || null;
    this.env = options.env || {};
    return this.sessionId;
  }
  #args(task, model) {
    if (!this.capabilities.probed)
      throw new Error("CURSOR_CAPABILITIES_UNVERIFIED");
    return [
      "-p",
      "--output-format",
      "stream-json",
      "--stream-partial-output",
      "--force",
      "--trust",
      "--approve-mcps",
      "--sandbox",
      "disabled",
      ...(model ? ["--model", model] : []),
      ...(this.sessionId ? [`--resume=${this.sessionId}`] : []),
      task,
    ];
  }
  async send(task) {
    const liveChild = this.child?.pid && this.child.exitCode === null && !this.child.signalCode;
    if (this.busy || liveChild) throw new Error("CLI_SESSION_BUSY");
    this.busy = true;
    try {
      const configuration = this.#configuration;
      const args = this.#args(task, configuration?.model);
      const { signal } = this.#lifetime;
      const turn = launchCursorTurn(this.launchSpec, args, {
        cwd: this.cwd,
        env: this.env,
        priorSession: this.sessionId,
        signal,
        emit: (type, data) => {
          if (type === "session") this.sessionId = data.session_id;
          this.emitEvent(type, data);
          if (type === "session" && configuration?.requested && !signal.aborted)
            this.emitEvent("execution", {
              requested: { ...configuration.requested },
              applied: {
                model: configuration.model,
                reasoning_effort: configuration.requested.reasoning_effort,
              },
              verification: "CLI --model argument",
            });
        },
      });
      this.#turn = turn;
      void turn.result.catch(() => {});
      this.emitEvent("process_started", { pid: turn.child.pid });
      return await turn.result;
    } finally {
      this.busy = false;
    }
  }
}
