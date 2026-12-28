import { EventEmitter } from "node:events";
import { adapterCapabilities, requireNativeSessionId } from "../agents.mjs";
import { killTree } from "../process.mjs";
import { observeRejection, observeSafely } from "../system-errors.mjs";

/**
 * @typedef {import("../discover.mjs").LaunchSpec} LaunchSpec
 * @typedef {import("../agents.mjs").WorkerEvent} WorkerEvent
 * @typedef {import("../agents.mjs").WorkerPayloads} WorkerPayloads
 * @typedef {{[K in keyof WorkerPayloads]: [type: K, data: WorkerPayloads[K]]}[keyof WorkerPayloads]} WorkerEmission
 */

// Codex and Cursor validate options asynchronously for a future launch.
// A failed check never supersedes a valid selection, even if it started later.
/** @template {object} T */
export class VerifiedSelection {
  #attempt = 0;
  #committed = 0;
  /** @type {Readonly<T> | undefined} */
  #current;

  /** @param {T} [initial] */
  constructor(initial) {
    this.#current = initial && Object.freeze(initial);
  }

  get current() { return this.#current; }

  begin() {
    const order = ++this.#attempt;
    /** @param {T | undefined} value */
    const commit = (value) => {
      if (order <= this.#committed) return;
      this.#committed = order;
      this.#current = value && Object.freeze(value);
    };
    return commit;
  }
}

// Direct observers can be supplied by diagnostic clients. A rejection may
// contain an entire private frame, so only report its category.
function reportEventFailure() {
  console.error("WORKER_EVENT_LISTENER_FAILED");
}

/** @extends {EventEmitter<{ event: [WorkerEvent] }>} */
export class Adapter extends EventEmitter {
  /** @type {Readonly<LaunchSpec>} */
  #spec;
  /** @type {((spec: LaunchSpec) => void) | undefined} */
  verifyLaunch;
  /** @type {import("../process.mjs").Rpc | undefined} */
  rpc;
  /** @type {string | null} */
  sessionId = null;

  /** @param {import("../agents.mjs").WorkerKind} kind @param {LaunchSpec} spec */
  constructor(kind, spec) {
    super();
    this.kind = kind;
    this.#spec = spec;
    this.capabilities = adapterCapabilities(kind);
    this.busy = false;
  }

  /** @protected @param {import("../process.mjs").Rpc} rpc */
  bindRpc(rpc) {
    this.rpc = rpc;
    rpc.on("hostNotice", text => this.emitEvent("diagnostic", { text }));
  }

  /** @param {WorkerEmission} args */
  emitEvent(...[type, data]) {
    // The adapter can still use this frame to verify a turn or bill usage.
    // Preserve EventEmitter ordering, once wrappers and synchronous failures.
    for (const listener of this.rawListeners("event")) {
      const event = /** @type {WorkerEvent} */ ({ type, data: structuredClone(data) });
      observeRejection(listener.call(this, event), reportEventFailure);
    }
  }

  get spec() {
    return this.#spec;
  }

  get launchSpec() {
    this.verifyLaunch?.(this.#spec);
    return this.#spec;
  }

  /** @protected */
  requireRpcSession() {
    const { rpc, sessionId } = this;
    if (rpc?.terminalError) throw rpc.terminalError;
    if (!rpc) throw new Error("SESSION_ID_UNVERIFIABLE");
    return { rpc, sessionId: requireNativeSessionId(sessionId) };
  }

  get child() {
    return this.rpc?.child;
  }

  // A disconnected transport may still have a host that needs termination.
  get hostPid() {
    const child = this.child;
    return child?.exitCode === null && !child.signalCode ? child.pid ?? null : null;
  }

  /** @param {() => void} close */
  onHostExit(close) {
    const child = this.child;
    if (child?.exitCode === null && !child.signalCode) {
      child.once("exit", close);
      child.once("close", close);
    } else close();
  }

  get disconnected() {
    return this.rpc?.dead === true;
  }

  get acceptsMcpBinding() {
    return !this.disconnected;
  }

  /** @this {Adapter & { notifyInterrupt?(): unknown }} */
  async interrupt() {
    // The protocol hint is best effort. Only native teardown confirms the stop.
    observeSafely(() => this.notifyInterrupt?.(), () => {});
    await this.destroy();
  }

  async destroy() {
    if (this.rpc) await this.rpc.destroy();
    else await killTree(this.child);
  }
}
