import { requireNativeSessionId } from "./agents.mjs";
import { asError, observeRejection, observeSafely } from "./system-errors.mjs";
import { mcpScript } from "./discover.mjs";

/**
 * @typedef {import("../projection").WorkspaceCollaboration} Workspace
 * @typedef {import("../projection").ScheduledTask} ScheduledTask
 * @typedef {import("./agents.mjs").WorkerStart} WorkerStart
 * @typedef {import("./agents.mjs").ExecutionSelection} ExecutionSelection
 * @typedef {(event: import("./agents.mjs").WorkerEvent) => void} WorkerListener
 * @typedef {(collaboration: Workspace, task: ScheduledTask, signal?: AbortSignal) => {url: string, token: string}} IssueWorkerEndpoint
 * @typedef {{text: string, session_id: string, usage?: import("./usage-events.mjs").UsageReport | null}} WorkerReply
 * @typedef {{
 *   readonly hostPid: number | null, readonly disconnected: boolean, readonly acceptsMcpBinding: boolean,
 *   on(name: "event", listener: WorkerListener): void,
 *   off(name: "event", listener: WorkerListener): void,
 *   removeAllListeners(): void,
 *   onHostExit?(close: () => void): void,
 *   renewGrant?(options: WorkerStart): void,
 *   start(options: WorkerStart): Promise<string | null>,
 *   configure?(selection: ExecutionSelection, options: {routing?: ScheduledTask["routing"]}): Promise<void>,
 *   send(prompt: string): Promise<WorkerReply>,
 *   interrupt(): Promise<void>, destroy(): Promise<void>
 * }} WorkerAdapter
 * @typedef {{listener: WorkerListener | null, receive: WorkerListener}} Subscription
 * @typedef {{adapter: WorkerAdapter, lifetime: AbortController, retiring: boolean, launchToken?: string, subscription?: Subscription,
 *   startup: Promise<void> | null, termination: Promise<void> | null}} WorkerEntry
 */

/**
 * @param {Workspace} collaboration @param {ScheduledTask} task
 * @param {IssueWorkerEndpoint} [issueEndpoint]
 * @param {AbortSignal} [signal]
 * @returns {WorkerStart}
 */
export function workerLaunchOptions(collaboration, task, issueEndpoint, signal) {
  const sessionId = collaboration.participants[task.to]?.session_id;
  // Historical absent and empty ids both mean a fresh session.
  if (sessionId != null && sessionId !== "") requireNativeSessionId(sessionId);
  const endpoint = issueEndpoint?.(collaboration, task, signal);
  const identity = {
    AGENTSBRIDGE_COLLAB_ID: collaboration.id,
    AGENTSBRIDGE_EPOCH: String(task.epoch),
    AGENTSBRIDGE_AGENT: task.to,
  };
  const env = endpoint ? {
    AGENTSBRIDGE_URL: endpoint.url,
    AGENTSBRIDGE_TOKEN: endpoint.token,
    ...identity,
  } : identity;
  return {
    cwd: collaboration.cwd,
    sessionId,
    // Depth belongs to the CLI host. Keep the ACP server descriptor unchanged.
    env: { ...env, MESH_DEPTH: String(task.delegate_depth) },
    mcpServers: endpoint ? [{
      name: "agentsbridge",
      command: process.execPath,
      args: [mcpScript],
      env: Object.entries(env).map(([name, value]) => ({ name, value })),
    }] : [],
  };
}

/** @param {WorkerAdapter} adapter @param {boolean} interrupt */
async function terminateAdapter(adapter, interrupt) {
  try {
    return await (interrupt ? adapter.interrupt() : adapter.destroy());
  } catch (reason) {
    if (typeof reason === "string" && reason.trim()) throw new Error(reason, { cause: reason });
    throw asError(reason, "PROCESS_TREE_TERMINATION_UNCONFIRMED");
  }
}

// A callback already captured by the emitter can run after off() returns.
// Only its original attachment may deliver events, even on the same adapter.
/** @param {WorkerEntry} entry @param {WorkerListener} listener @param {(error: Error) => void} report */
function subscribe(entry, listener, report) {
  if (entry.subscription) throw new Error("CLI_SESSION_BUSY");
  const { adapter } = entry;
  /** @param {unknown} reason */
  const onFailure = reason => report(asError(reason, "WORKER_EVENT_LISTENER_FAILED"));
  /** @type {Subscription} */
  const subscription = {
    listener,
    receive(event) {
      if (subscription.listener && event.type === "process_started") {
        const host = entry.lifetime;
        adapter.onHostExit?.(() => host.abort());
      }
      observeRejection(subscription.listener?.call(adapter, event), onFailure);
    },
  };
  entry.subscription = subscription;
  adapter.on("event", subscription.receive);
}

/** @param {WorkerEntry} entry */
function disconnect(entry) {
  if (entry.subscription) entry.subscription.listener = null;
  entry.subscription = undefined;
}

export class WorkerRuntime {
  #createAdapter;
  #report;
  /** @type {WorkerEntry | null} */
  #current = null;

  /** @param {() => WorkerAdapter} createAdapter @param {(error: Error) => unknown} [report] */
  constructor(createAdapter, report = console.error) {
    this.#createAdapter = createAdapter;
    this.#report = (/** @type {unknown} */ reason) =>
      observeSafely(() => report(asError(reason, "WORKER_LISTENER_CLEANUP_FAILED")));
  }

  get liveHostPid() {
    const adapter = this.#current?.adapter;
    return adapter?.acceptsMcpBinding ? adapter.hostPid : null;
  }

  get mcpBinding() {
    const pid = this.liveHostPid;
    const entry = this.#current;
    return pid && entry && !entry.retiring && !entry.lifetime.signal.aborted ? { pid, token: entry.launchToken } : null;
  }

  /**
   * @param {WorkerListener} listener @param {(signal: AbortSignal) => WorkerStart} startOptions
   * @param {() => boolean} [canAttach]
   * @returns {Promise<string | null> | null}
   */
  attach(listener, startOptions, canAttach = () => true) {
    if (!canAttach()) return null;
    const current = this.#current;
    if (current && !current.retiring && !current.adapter.disconnected) {
      if (current.startup || current.subscription) throw new Error("CLI_SESSION_BUSY");
      if (current.adapter.renewGrant) {
        // Per-turn hosts keep the native conversation, never its old token.
        current.lifetime.abort();
        current.lifetime = new AbortController();
        try {
          const options = startOptions(current.lifetime.signal);
          if (current.retiring || !canAttach()) {
            current.lifetime.abort();
            return null;
          }
          current.adapter.renewGrant(options);
          current.launchToken = options.env?.AGENTSBRIDGE_TOKEN;
        } catch (error) {
          current.lifetime.abort();
          throw error;
        }
      }
      subscribe(current, listener, this.#report);
      return null;
    }
    // A disconnected transport with no host left can be replaced even if
    // the old interrupt is still returning. Never reuse its launch token.
    if (current && (current.startup || current.adapter.hostPid != null || !current.adapter.disconnected))
      return this.terminate().then(() => this.attach(listener, startOptions, canAttach));

    if (current) {
      current.lifetime.abort();
      disconnect(current);
    }
    const adapter = this.#createAdapter();
    /** @type {PromiseWithResolvers<void>} */
    const startup = Promise.withResolvers();
    /** @type {WorkerEntry} */
    const entry = { adapter, lifetime: new AbortController(), startup: startup.promise, termination: null, retiring: false };
    this.#current = entry;
    const finish = () => {
      entry.startup = null;
      startup.resolve();
    };
    const failed = () => { entry.retiring = true; entry.lifetime.abort(); };
    const abandon = () => {
      failed();
      finish();
      return null;
    };
    // The factory, listener registration and grant supplier can each
    // synchronously stop this turn. Leave retirement to the current owner.
    const canStart = () => !entry.retiring && canAttach();
    try {
      if (!canStart()) return abandon();
      subscribe(entry, listener, this.#report);
      if (!canStart()) return abandon();
      const options = startOptions(entry.lifetime.signal);
      if (!canStart()) return abandon();
      entry.launchToken = options?.env?.AGENTSBRIDGE_TOKEN;
      const started = Promise.resolve(adapter.start(options));
      // Seal failures before releasing the startup gate. Keep the original
      // settlement chain so queued session confirmations precede configuration.
      void started.catch(failed);
      return started.finally(finish);
    } catch (error) {
      abandon();
      throw error;
    }
  }

  /** @param {ExecutionSelection} execution @param {ScheduledTask["routing"]} [routing] */
  configure(execution, routing) {
    const adapter = this.#activeAdapter();
    if (Object.keys(execution).length && !adapter.configure)
      throw new Error("CLI_EXECUTION_OPTIONS_UNSUPPORTED");
    return adapter.configure?.(execution, { routing });
  }

  /** @param {string} prompt */
  send(prompt) {
    return this.#activeAdapter().send(prompt);
  }

  #activeAdapter() {
    if (!this.#current || this.#current.retiring)
      throw new Error("CLI_SESSION_CLOSED");
    if (this.#current.startup) throw new Error("CLI_SESSION_BUSY");
    return this.#current.adapter;
  }

  /** @param {WorkerListener} listener */
  detach(listener) {
    const entry = this.#current;
    const subscription = entry?.subscription;
    if (!entry || subscription?.listener !== listener) return;
    disconnect(entry);
    try {
      entry.adapter.off("event", subscription.receive);
    } catch (reason) {
      // Never reuse a transport that could not detach its previous turn.
      // A failed or pending native retirement keeps its own retry policy.
      const cleanup = entry.retiring ? undefined : this.terminate();
      this.#report(reason);
      return cleanup;
    }
    return undefined;
  }

  /** @param {(error: Error) => void} onFailure */
  interruptAfterDeadline(onFailure) {
    const entry = this.#current;
    return this.terminate(true).catch((error) => {
      if (this.#current === entry) observeRejection(onFailure(error), this.#report);
    });
  }

  terminate(interrupt = false) {
    const entry = this.#current;
    if (!entry) return Promise.resolve();
    if (entry.termination) return entry.termination;
    entry.retiring = true;
    entry.termination = this.#retire(entry, interrupt);
    entry.lifetime.abort();
    return entry.termination;
  }

  /** @param {WorkerEntry} entry @param {boolean} interrupt */
  async #retire(entry, interrupt) {
    // Publish this attempt before synchronous reentry. A single initial yield
    // keeps the same settlement order as an interrupt queued by the deadline.
    await Promise.resolve();
    const startup = entry.startup;
    try {
      await terminateAdapter(entry.adapter, interrupt);
      if (startup) {
        // Startup can acquire resources after the first termination returns.
        await startup;
        await terminateAdapter(entry.adapter, false);
      }
      if (this.#current === entry) {
        disconnect(entry);
        this.#current = null;
        // Listener diagnostics cannot reverse confirmed process retirement.
        observeSafely(() => entry.adapter.removeAllListeners(), this.#report);
      }
    } catch (error) {
      entry.termination = null;
      throw error;
    }
  }
}
