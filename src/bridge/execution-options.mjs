import { addAbortListener } from "node:events";
import { cliWorkingDirectory, discover } from "./discover.mjs";
import { readUntilAborted } from "./abortable-read.mjs";
import { Rpc, launch, killTree } from "./process.mjs";
import {
  acpArgs,
  createAcpConfiguration,
  initializeAcp,
} from "./adapters/acp-profile.mjs";
import { readCodexModels } from "./adapters/codex-models.mjs";
import { parseCursorModels } from "./cursor-models.mjs";
import { workerKinds } from "./agents.mjs";
import { readAppManifest } from "./version.mjs";
import { cliInstallationRevision } from "./probed.mjs";
export class CatalogGate {
  #closed;

  constructor(limit = 2, queueLimit = 8, timeout = 30000) {
    Object.assign(this, { limit, queueLimit, timeout });
    this.active = 0;
    this.queue = [];
  }
  async acquire(signal) {
    signal?.throwIfAborted();
    if (this.#closed) throw this.#closed;
    if (this.active < this.limit) this.active++;
    else {
      if (this.queue.length >= this.queueLimit)
        throw new Error("MODEL_CATALOG_BUSY");
      const { promise, resolve, reject } = Promise.withResolvers();
      const entry = {
        resolve,
        cancel: (error) => {
          const index = this.queue.indexOf(entry);
          if (index === -1) return;
          this.queue.splice(index, 1);
          reject(error);
        },
      };
      this.queue.push(entry);
      const timer = setTimeout(
        () => entry.cancel(new Error("MODEL_CATALOG_QUEUE_TIMEOUT")),
        this.timeout,
      );
      const listener = signal && addAbortListener(signal, () => entry.cancel(signal.reason));
      try {
        await promise;
      } finally {
        clearTimeout(timer);
        listener?.[Symbol.dispose]();
      }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) next.resolve();
      else this.active--;
    };
  }

  close(reason) {
    this.#closed = reason;
    for (const entry of [...this.queue]) entry.cancel(reason);
  }
}

async function runProbe({ signal, recordCleanupFailure }, read, dispose) {
  try {
    return await readUntilAborted(signal, read);
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    try {
      await dispose();
    } catch (error) {
      recordCleanupFailure(error, dispose);
      throw error;
    }
  }
}

async function cursorCatalog(spec, cwd, probe) {
  let child, timer;
  const stdout = await runProbe(
    probe,
    () => new Promise((resolve, reject) => {
      const lines = [];
      let bytes = 0,
        diagnostic = "";
      child = launch(spec, ["--list-models"], {
        cwd,
        onLine: (line) => {
          bytes += Buffer.byteLength(line);
          if (bytes > 1048576) reject(new Error("MODEL_CATALOG_TOO_LARGE"));
          else lines.push(line);
        },
        onErrorLine: (line) => {
          diagnostic = (diagnostic + line).slice(-1000);
        },
      });
      child.on("error", reject);
      child.on("protocolError", reject);
      child.on("close", (code) =>
        code === 0
          ? resolve(lines.join("\n"))
          : reject(new Error(`MODEL_CATALOG_EXIT_${code}: ${diagnostic}`)),
      );
      timer = setTimeout(
        () => reject(new Error("MODEL_CATALOG_TIMEOUT")),
        20000,
      );
    }),
    () => {
      clearTimeout(timer);
      return killTree(child);
    },
  );
  return {
    agent: "cursor",
    models: parseCursorModels(stdout),
    source: "CLI --list-models",
  };
}
export function createModelCatalog() {
  const cache = new Map();
  const inFlight = new Map();
  const unconfirmed = new Map();
  const gate = new CatalogGate();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let closing;

  async function query(
    { to, cwd, model, refresh = false, specs } = {},
    { signal: caller, onCleanupFailure } = {},
  ) {
    signal.throwIfAborted();
    caller?.throwIfAborted();
    if (!workerKinds.includes(to)) throw new Error("UNKNOWN_AGENT");
    const workspace = cliWorkingDirectory(cwd);
    const pinned = specs != null;
    const pinnedSpec = specs?.[to];
    const resolveSource = () => {
      const spec = pinned ? pinnedSpec : discover({ cwd: workspace })[to];
      if (!spec?.available) return;
      const request = catalogRequest(to, spec, workspace, model);
      const key = JSON.stringify([to, spec.command, spec.args, workspace, request.model]);
      return { spec, request, key };
    };
    let entry, key;
    // Keep one probe and its cleanup per query key, even across CLI updates.
    for (;;) {
      signal.throwIfAborted();
      caller?.throwIfAborted();
      const current = resolveSource();
      if (!current) throw new Error(`CLI_NOT_INSTALLED: ${to}`);
      const { spec, request } = current;
      key = current.key;
      const readRevision = () => cliInstallationRevision(spec, workspace);
      const revision = readRevision();
      const cached = cache.get(key);
      if (!refresh && revision !== null && cached?.revision === revision && cached.expires > Date.now())
        return cached.value;
      const pending = inFlight.get(key);
      const failed = unconfirmed.get(key);
      if (!pending && !failed) {
        entry = startProbe(key, revision, () => {
          if (revision !== null && revision !== readRevision())
            throw new Error(`CLI_CHANGED_DURING_PROBE: ${to}`);
        }, request.read);
        break;
      }
      if (pending && revision !== null && pending.revision === revision && !pending.controller.signal.aborted) {
        entry = pending;
        break;
      }
      const settle = () => pending ? pending.result.catch(() => {}) : failed.retry();
      try {
        if (caller) await readUntilAborted(caller, settle);
        else await settle();
      } catch (error) {
        caller?.throwIfAborted();
        if (failed) onCleanupFailure?.(failed);
        throw error;
      }
      caller?.throwIfAborted();
      if (pending?.cleanupFailure) {
        onCleanupFailure?.(pending.cleanupFailure);
        throw pending.cleanupFailure.error;
      }
    }

    entry.readers++;
    try {
      const value = await (caller
        ? readUntilAborted(caller, () => entry.result)
        : entry.result);
      // Selectors can move even though the process and its installation have not.
      if (!pinned && resolveSource()?.key !== key)
        throw new Error(`CLI_CHANGED_DURING_PROBE: ${to}`);
      return value;
    } finally {
      entry.readers--;
      const cancelingProbe = entry.readers === 0 && caller?.aborted && inFlight.get(key) === entry;
      if (cancelingProbe) {
        entry.controller.abort(caller.reason);
        await entry.result.catch(() => {});
      }
      if (entry.cleanupFailure) {
        onCleanupFailure?.(entry.cleanupFailure);
        if (cancelingProbe) throw entry.cleanupFailure.error;
      }
    }
  }

  function startProbe(key, revision, assertCurrent, read) {
    const controller = new AbortController();
    const entry = { controller, readers: 0, revision };
    const probeSignal = AbortSignal.any([signal, controller.signal]);
    async function readProbe() {
      const release = await gate.acquire(probeSignal);
      try {
        probeSignal.throwIfAborted();
        assertCurrent();
        return await read({
          signal: probeSignal,
          recordCleanupFailure(error, dispose) {
            const cleanup = recoverableCleanup(error, async () => {
              await dispose();
              unconfirmed.delete(key);
              release();
            });
            entry.cleanupFailure = cleanup;
            unconfirmed.set(key, cleanup);
          },
        });
      } finally {
        if (!entry.cleanupFailure) release();
      }
    }
    entry.result = readProbe()
      .then((value) => {
        probeSignal.throwIfAborted();
        assertCurrent();
        if (revision === null) return value;
        const now = Date.now();
        for (const [entry, item] of cache)
          if (item.expires <= now) cache.delete(entry);
        while (cache.size >= 32) cache.delete(cache.keys().next().value);
        cache.set(key, { revision, value, expires: now + 300000 });
        return value;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, entry);
    return entry;
  }

  function close(reason = new Error("MODEL_CATALOG_CLOSED")) {
    if (closing) return closing;
    lifetime.abort(reason);
    gate.close(reason);
    cache.clear();
    const pending = [...inFlight.values()];
    closing = Promise.allSettled(pending.map(({ result }) => result)).then(async () => {
      const cleanups = [...unconfirmed.values()];
      const retried = await Promise.allSettled(cleanups.map(({ retry }) => retry()));
      const failedProbe = pending.find(({ cleanupFailure }) => cleanupFailure);
      if (failedProbe) throw failedProbe.cleanupFailure.error;
      const failedRetry = retried.find(({ status }) => status === "rejected");
      if (failedRetry) throw failedRetry.reason;
    });
    return closing;
  }

  return { query, close };
}

function recoverableCleanup(error, dispose) {
  let retry;
  return {
    error,
    retry() {
      return retry ??= Promise.resolve().then(dispose).catch((error) => {
        retry = undefined;
        throw error;
      });
    },
  };
}

function catalogRequest(to, spec, cwd, model) {
  if (to === "cursor") return { read: (probe) => cursorCatalog(spec, cwd, probe) };
  const codex = to === "codex";
  const selectedModel = codex ? undefined : model || undefined;
  return {
    model: selectedModel,
    read(probe) {
      const rpc = new Rpc(spec, codex ? ["app-server", "--stdio"] : acpArgs(to), { cwd });
      return runProbe(
        probe,
        (signal) => codex
          ? codexCatalog(rpc, signal)
          : acpCatalog(rpc, to, cwd, selectedModel, signal),
        () => rpc.destroy(),
      );
    },
  };
}

async function codexCatalog(rpc, signal) {
  await rpc.request(
    "initialize",
    {
      clientInfo: {
        name: "agentsbridge-options",
        version: readAppManifest().version,
      },
      capabilities: { experimentalApi: true },
    },
    20000,
  );
  signal.throwIfAborted();
  await rpc.notify("initialized");
  const data = await readCodexModels(rpc, signal);
  return {
    agent: "codex",
    models: data.map((m) => ({
      id: m.model,
      label: m.displayName,
      efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort),
      default_effort: m.defaultReasoningEffort,
      is_default: m.isDefault,
    })),
    source: "Codex model/list",
  };
}

async function acpCatalog(rpc, to, cwd, model, signal) {
  await initializeAcp(rpc, to, "agentsbridge-options", 20000);
  signal.throwIfAborted();
  const configuration = createAcpConfiguration(rpc, to);
  rpc.on("message", configuration.observe);
  try {
    await configuration.open("session/new", { cwd, mcpServers: [] }, 20000);
    signal.throwIfAborted();
    if (model) await configuration.apply({ model });
    return { agent: to, ...configuration.catalog() };
  } finally {
    rpc.off("message", configuration.observe);
  }
}
