import { Adapter, VerifiedSelection } from "./base.mjs";
import { cursorTurnArgs, launchCursorTurn } from "./cursor-turn.mjs";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { createModelCatalog } from "../execution-options.mjs";
import { bulkGrokExecution, resolveCursorExecution } from "../cursor-models.mjs";
import { cursorEnvironment } from "../launch-environment.mjs";
import { isMissingPath } from "../system-errors.mjs";
import { isNativeSessionId, normalizeExecution } from "../agents.mjs";

/**
 * @typedef {import("../agents.mjs").ExecutionSelection} ExecutionSelection
 * @typedef {Pick<ReturnType<typeof createModelCatalog>, "query">} CatalogReader
 * @typedef {{ model?: string, modelCatalog?: CatalogReader }} CursorOptions
 * @typedef {{ model: string, requested?: ExecutionSelection }} CursorSelection
 */

/** @param {string} cwd @param {string | undefined} profile @param {string} sessionId */
function hasStoredSession(cwd, profile, sessionId) {
  // This opaque id is used as one path component only for the local lookup.
  if (!isNativeSessionId(sessionId) || /[\\/:\0]/.test(sessionId) || /^\.{1,2}\s*$/.test(sessionId))
    return false;
  const root = resolve(cwd, profile || join(homedir(), ".cursor"), "chats");
  try {
    return readdirSync(root).some((dir) => existsSync(join(root, dir, sessionId, "store.db")));
  } catch (error) {
    if (isMissingPath(error)) return false;
    throw error;
  }
}

export class CursorAdapter extends Adapter {
  #modelCatalog;
  /** @type {string | undefined} */
  #cwd;
  /** @type {Readonly<NodeJS.ProcessEnv> | undefined} */
  #env;
  #lifetime = new AbortController();
  /** @type {Set<ReturnType<CatalogReader["query"]>>} */
  #catalogReads = new Set();
  /** @type {Set<import("../execution-options.mjs").CleanupFailure>} */
  #cleanupFailures = new Set();
  /** @type {VerifiedSelection<CursorSelection>} */
  #configuration;
  /** @type {ReturnType<typeof launchCursorTurn> | undefined} */
  #turn;

  /** @param {import("../discover.mjs").LaunchSpec} spec @param {CursorOptions} [options] */
  constructor(spec, { model, modelCatalog = createModelCatalog() } = {}) {
    super("cursor", spec);
    this.#configuration = new VerifiedSelection(model ? { model } : undefined);
    this.#modelCatalog = modelCatalog;
  }

  get acceptsMcpBinding() {
    return this.#turn?.active ?? false;
  }

  get child() {
    return this.#turn?.child;
  }

  /**
   * @param {ExecutionSelection} [selection]
   * @param {{routing?: Pick<ReturnType<typeof import("../routing.mjs").routeTask>, "selected">}} [options]
   */
  async configure(selection = {}, { routing } = {}) {
    const { signal } = this.#lifetime;
    signal.throwIfAborted();
    const execution = normalizeExecution(selection);
    const commit = this.#configuration.begin();
    const useDefault = !Object.keys(execution).length;
    const bulkDefault = useDefault && routing?.selected === "cursor";
    if (useDefault && !bulkDefault) return commit(undefined);
    if (!bulkDefault && !execution.model)
      throw new Error("MODEL_REQUIRED_FOR_CURSOR_EFFORT");
    const read = this.#modelCatalog.query({
      to: "cursor",
      cwd: this.#cwd,
      cursorConfig: this.#env ? this.#env.CURSOR_CONFIG_DIR ?? null : undefined,
      specs: { cursor: this.spec },
    }, {
      signal,
      onCleanupFailure: (failure) => { this.#cleanupFailures.add(failure); },
    });
    this.#catalogReads.add(read);
    try {
      const catalog = await read;
      signal.throwIfAborted();
      const requested = bulkDefault ? bulkGrokExecution(catalog.models) : execution;
      commit({ model: resolveCursorExecution(catalog.models, requested), requested });
    } finally {
      this.#catalogReads.delete(read);
    }
  }

  async destroy() {
    const [catalog, native] = await Promise.allSettled([
      this.#disposeCatalogReads(),
      super.destroy(),
    ]);
    if (native.status === "rejected") throw native.reason;
    if (catalog.status === "rejected") throw catalog.reason;
  }

  async #disposeCatalogReads() {
    // Only retry previously reported failures. Newly failed cancellations
    // remain visible to the owner and keep their handles for the next attempt.
    const previous = [...this.#cleanupFailures];
    this.#lifetime.abort();
    await Promise.allSettled(this.#catalogReads);
    const retries = await Promise.allSettled(previous.map(async (failure) => {
      await failure.retry();
      this.#cleanupFailures.delete(failure);
    }));
    for (const attempt of retries)
      if (attempt.status === "rejected") throw attempt.reason;
    const [pending] = this.#cleanupFailures;
    if (pending) throw pending.error;
  }

  /** @param {import("../agents.mjs").WorkerStart} options */
  async start({ cwd, sessionId, env = {} }) {
    const launchEnv = cursorEnvironment(env);
    if (sessionId != null && sessionId !== "" && !hasStoredSession(cwd, launchEnv.CURSOR_CONFIG_DIR, sessionId))
      throw new Error(`RESUME_NOT_FOUND: ${sessionId}`);
    this.#cwd = cwd;
    this.#env = launchEnv;
    this.sessionId = sessionId || null;
    return this.sessionId;
  }

  /** @param {import("../agents.mjs").WorkerStart} options */
  renewGrant({ env }) {
    this.#env = Object.freeze({ ...env, CURSOR_CONFIG_DIR: this.#env?.CURSOR_CONFIG_DIR });
  }

  /** @param {string} task */
  async send(task) {
    if (this.busy || this.hostPid !== null) throw new Error("CLI_SESSION_BUSY");
    this.busy = true;
    try {
      const configuration = this.#configuration.current;
      if (!this.capabilities.probed)
        throw new Error("CURSOR_CAPABILITIES_UNVERIFIED");
      const args = cursorTurnArgs(task, {
        sessionId: this.sessionId, model: configuration?.model, profile: "managed",
      });
      const { signal } = this.#lifetime;
      const turn = launchCursorTurn(this.launchSpec, args, {
        cwd: this.#cwd,
        env: this.#env,
        priorSession: this.sessionId,
        signal,
        emit: (...args) => {
          const [type, data] = args;
          if (type === "session") this.sessionId = data.session_id;
          this.emitEvent(...args);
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
