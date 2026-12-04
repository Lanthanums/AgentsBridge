async function terminateAdapter(adapter, interrupt) {
  try {
    return await (interrupt ? adapter.interrupt() : adapter.destroy());
  } catch (reason) {
    const message = typeof reason === "string" ? reason : reason?.message;
    if (typeof message === "string" && message.trim()) {
      if (reason instanceof Error) throw reason;
      throw new Error(message, { cause: reason });
    }
    throw new Error("PROCESS_TREE_TERMINATION_UNCONFIRMED", { cause: reason });
  }
}

export class WorkerRuntime {
  #createAdapter;
  #current = null;

  constructor(createAdapter) {
    this.#createAdapter = createAdapter;
  }

  get #processHostPid() {
    const adapter = this.#current?.adapter;
    const child = adapter?.rpc?.child || adapter?.child;
    return child?.exitCode === null && !child.signalCode ? child.pid : null;
  }

  get liveHostPid() {
    const adapter = this.#current?.adapter;
    if (adapter?.rpc?.dead || adapter?.acceptsMcpBinding === false) return null;
    return this.#processHostPid;
  }

  get mcpBinding() {
    const pid = this.liveHostPid;
    return pid && !this.#current.retiring ? { pid, token: this.#current.launchToken } : null;
  }

  attach(listener, startOptions, canAttach = () => true) {
    if (!canAttach()) return null;
    let entry = this.#current;
    const start = !entry || entry.retiring || entry.adapter.rpc?.dead;
    if (start) {
      if (entry && (entry.startup || this.#processHostPid !== null || (entry.retiring && !entry.adapter.rpc?.dead)))
        return this.terminate().then(() => this.attach(listener, startOptions, canAttach));
      entry = { adapter: this.#createAdapter(), startup: null, termination: null, retiring: false };
      this.#current = entry;
    }
    const { adapter } = entry;
    adapter.on("event", listener);
    if (!start) return null;
    const startup = Promise.withResolvers();
    entry.startup = startup.promise;
    const finishStartup = () => {
      entry.startup = null;
      startup.resolve();
    };
    try {
      const options = startOptions();
      entry.launchToken = options?.env?.AGENTSBRIDGE_TOKEN;
      return Promise.resolve(adapter.start(options)).finally(finishStartup);
    } catch (error) {
      finishStartup();
      throw error;
    }
  }

  configure(execution, routing) {
    const adapter = this.#activeAdapter();
    if (Object.keys(execution).length && !adapter.configure)
      throw new Error("CLI_EXECUTION_OPTIONS_UNSUPPORTED");
    return adapter.configure?.(execution, { routing });
  }

  send(prompt) {
    return this.#activeAdapter().send(prompt);
  }

  #activeAdapter() {
    if (!this.#current || this.#current.retiring)
      throw new Error("CLI_SESSION_CLOSED");
    return this.#current.adapter;
  }

  detach(listener) {
    this.#current?.adapter.off("event", listener);
  }

  interruptAfterDeadline(onFailure) {
    const entry = this.#current;
    return this.terminate(true).catch((error) => {
      if (this.#current === entry) onFailure(error);
    });
  }

  terminate(interrupt = false) {
    const entry = this.#current;
    if (!entry) return Promise.resolve();
    if (entry.termination) return entry.termination;
    entry.retiring = true;
    const attempt = Promise.withResolvers();
    entry.termination = attempt.promise;
    queueMicrotask(async () => {
      const startup = entry.startup;
      try {
        await terminateAdapter(entry.adapter, interrupt);
        if (startup) {
          // Startup can acquire resources after the first termination returns.
          await startup;
          await terminateAdapter(entry.adapter, false);
        }
        if (this.#current === entry) {
          this.#current = null;
          entry.adapter.removeAllListeners();
        }
        attempt.resolve();
      } catch (error) {
        entry.termination = null;
        attempt.reject(error);
      }
    });
    return attempt.promise;
  }
}
