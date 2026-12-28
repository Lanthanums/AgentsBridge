import { addAbortListener } from "node:events";
import { readUntilAborted } from "./abortable-read.mjs";
import { setWithFifoLimit } from "./fifo-map.mjs";
import { freezeJson } from "./json-object.mjs";
import { createCatalogSource } from "./model-catalog-source.mjs";

/**
 * @typedef {import("../model-catalog").CatalogResult} CatalogResult
 * @typedef {ReturnType<typeof createCatalogSource>} CatalogSource
 * @typedef {ReturnType<typeof recoverableCleanup>} CleanupFailure
 * @typedef {{ signal?: AbortSignal, onCleanupFailure?(failure: CleanupFailure): void }} ReaderOptions
 * @typedef {{ key: string, revision: string | null, readers: number, controller: AbortController,
 *   result: Promise<CatalogResult>, cleanupFailure?: CleanupFailure }} ProbeEntry
 */

export class CatalogGate {
  #limit;
  #queueLimit;
  #timeout;
  #active = 0;
  /** @type {Array<{resolve(): void, cancel(reason: unknown): void}>} */
  #queue = [];
  /** @type {Error | undefined} */
  #closed;

  constructor(limit = 2, queueLimit = 8, timeout = 30000) {
    this.#limit = limit;
    this.#queueLimit = queueLimit;
    this.#timeout = timeout;
  }

  /** @param {AbortSignal} [signal] */
  async acquire(signal) {
    signal?.throwIfAborted();
    if (this.#closed) throw this.#closed;
    if (this.#active < this.#limit) this.#active++;
    else {
      if (this.#queue.length >= this.#queueLimit)
        throw new Error("MODEL_CATALOG_BUSY");
      /** @type {PromiseWithResolvers<void>} */
      const { promise, resolve, reject } = Promise.withResolvers();
      const entry = {
        resolve,
        /** @param {unknown} error */
        cancel: (error) => {
          const index = this.#queue.indexOf(entry);
          if (index === -1) return;
          this.#queue.splice(index, 1);
          reject(error);
        },
      };
      this.#queue.push(entry);
      const timer = setTimeout(
        () => entry.cancel(new Error("MODEL_CATALOG_QUEUE_TIMEOUT")),
        this.#timeout,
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
      const next = this.#queue.shift();
      if (next) next.resolve();
      else this.#active--;
    };
  }

  close(reason = new Error("MODEL_CATALOG_CLOSED")) {
    if (this.#closed) return;
    this.#closed = reason;
    for (const entry of [...this.#queue]) entry.cancel(reason);
  }
}

const catalogCapacity = 32;
const catalogLifetimeMs = 5 * 60 * 1000;

export function createModelCatalog() {
  /** @type {Map<string, {revision: string, value: CatalogResult, expires: number}>} */
  const cache = new Map();
  /** @type {Map<string, ProbeEntry>} */
  const inFlight = new Map();
  /** @type {Map<string, CleanupFailure>} */
  const unconfirmed = new Map();
  const gate = new CatalogGate();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  /** @type {Promise<void> | undefined} */
  let closing;

  /**
   * @param {import("./model-catalog-source.mjs").CatalogSelection} input
   * @param {ReaderOptions} [options]
   */
  async function query(input = { to: "" }, { signal: caller, onCleanupFailure } = {}) {
    signal.throwIfAborted();
    caller?.throwIfAborted();
    const { refresh } = input;
    const source = createCatalogSource(input);
    const reader = { source, signal: caller, onCleanupFailure };
    for (;;) {
      signal.throwIfAborted();
      caller?.throwIfAborted();
      const current = source.resolve();
      const { key, revision } = current;
      const failed = unconfirmed.get(key);
      const cached = cache.get(key);
      // A failed refresh still owns a supplier and its capacity. Recover it
      // before serving even an unexpired listing for this installation.
      if (!failed && !refresh && revision !== null && cached?.revision === revision && cached.expires > performance.now())
        return cached.value;

      const pending = inFlight.get(key);
      if (pending && revision !== null && pending.revision === revision && !pending.controller.signal.aborted)
        return subscribe(pending, reader);

      // Re-resolve the caller's source once the previous installation has exited.
      const settle = pending ? () => pending.result.catch(() => {}) : failed?.retry;
      if (!settle) return subscribe(startProbe(current), reader);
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
  }

  /** @param {ProbeEntry} entry @param {ReaderOptions & {source: CatalogSource}} reader */
  async function subscribe(entry, { signal: caller, source, onCleanupFailure }) {
    entry.readers++;
    try {
      const value = await (caller
        ? readUntilAborted(caller, () => entry.result)
        : entry.result);
      source.confirm(entry.key);
      return value;
    } finally {
      entry.readers--;
      const cancelingProbe = entry.readers === 0 && caller?.aborted && inFlight.get(entry.key) === entry;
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

  /** @param {ReturnType<CatalogSource["resolve"]>} request */
  function startProbe({ key, revision, assertCurrent, read }) {
    const controller = new AbortController();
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
    const result = readProbe()
      .then((value) => {
        probeSignal.throwIfAborted();
        assertCurrent();
        freezeJson(value);
        if (revision === null) return value;
        const now = performance.now();
        for (const [id, item] of cache)
          if (item.expires <= now) cache.delete(id);
        setWithFifoLimit(cache, key, { revision, value, expires: now + catalogLifetimeMs }, catalogCapacity);
        return value;
      })
      .finally(() => inFlight.delete(key));
    /** @type {ProbeEntry} */
    const entry = { key, controller, readers: 0, revision, result };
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
      const failedProbe = pending.find(({ cleanupFailure }) => cleanupFailure)?.cleanupFailure;
      if (failedProbe) throw failedProbe.error;
      for (const attempt of retried)
        if (attempt.status === "rejected") throw attempt.reason;
    });
    return closing;
  }

  return { query, close };
}

/** @param {unknown} error @param {() => Promise<void>} dispose */
function recoverableCleanup(error, dispose) {
  /** @type {Promise<void> | undefined} */
  let retry;
  return Object.freeze({
    error,
    retry() {
      return retry ??= Promise.resolve().then(dispose).catch((error) => {
        retry = undefined;
        throw error;
      });
    },
  });
}
