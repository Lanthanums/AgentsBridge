import { readFile } from "node:fs/promises";
import { readUntilAborted } from "#bridge/abortable-read.mjs";
import { isArtifactDelivery, isContentIdentity, isContentPath } from "#bridge/artifact-events.mjs";
import { verifyArtifactFile } from "#bridge/artifact-files.mjs";
import { decodeReferenceText, replayBlobDigest } from "#bridge/content-blobs.mjs";
import { isCliAvailability, isCommandPage, isModelCatalog } from "./desktop-replies.mjs";
import { replayMissingReference } from "./request-contract.mjs";

/**
 * @typedef {import("./renderer-api").DesktopParams} Params
 * @typedef {import("#bridge/event-envelope.mjs").JournalEvent} JournalEvent
 * @typedef {import("./desktop-transport.mjs").DesktopTransport} DesktopTransport
 */
/**
 * @template {"taskEvents" | "modelOptions"} Method
 * @typedef {Omit<Params[Method], "read_id"> & {read_id?: string}} OptionalReadId
 */

const timeoutMs = 5000;

/** @param {"history" | "reference"} kind */
function deadline(kind) {
  const message = kind === "history"
    ? "HISTORY_READ_TIMEOUT: Desktop history read"
    : "REFERENCE_READ_TIMEOUT: Content reference read";
  return { ms: timeoutMs, error: new Error(`${message} exceeded ${timeoutMs} ms.`) };
}

// A navigation has waiters (live events and reconnect) as well as a caller.
// Both cancellation and publication release those waiters, even on a failed read.
/** @template {object} Target @param {Target} target */
export function beginHistoryRead(target) {
  const controller = new AbortController();
  /** @type {PromiseWithResolvers<void>} */
  const { promise, resolve } = Promise.withResolvers();
  return {
    ...target,
    promise,
    resolve,
    /** @template T @param {(active: AbortSignal) => Promise<T>} read */
    run(read) {
      return readUntilAborted(controller.signal, read, deadline("history"));
    },
    cancel() {
      resolve();
      controller.abort();
    },
  };
}

/**
 * @param {{
 *   signal: AbortSignal, transport: Pick<DesktopTransport, "call">,
 *   selected: () => string | null | undefined,
 *   replayEvents?: () => readonly JournalEvent[]
 * }} options
 */
export function createDesktopReads({ signal, transport, selected, replayEvents }) {
  /** @type {{id?: string, controller: AbortController} | undefined} */
  let command;
  /** @type {Map<string, AbortController>} */
  const models = new Map();

  /** @param {OptionalReadId<"taskEvents">} params */
  async function taskEvents({ read_id: id, collab_id, ...query }) {
    signal.throwIfAborted();
    const previous = command;
    const controller = new AbortController();
    command = { id, controller };
    previous?.controller.abort();
    try {
      const page = await readUntilAborted(AbortSignal.any([signal, controller.signal]),
        (active) => transport.call("taskEvents", query, { signal: active }), deadline("history"));
      // The bridge resolves task ownership. The detail's expected owner is
      // local evidence for checking the reply, never an authority for the RPC.
      if (!isCommandPage(page, { ...query, collab_id }))
        throw new Error("INVALID_HISTORY_REPLY: Invalid command page");
      return page;
    } finally {
      if (command?.controller === controller) command = undefined;
    }
  }

  /** @param {Params["capabilities"]} params */
  async function capabilities(params) {
    const reply = await readUntilAborted(signal,
      (active) => transport.call("capabilities", params, { signal: active }));
    if (!isCliAvailability(reply)) throw new Error("INVALID_CAPABILITIES_REPLY");
    return reply;
  }

  /** @param {OptionalReadId<"modelOptions">} params */
  async function modelOptions({ read_id: id, ...query }) {
    signal.throwIfAborted();
    /** @param {AbortSignal} active */
    const read = async (active) => {
      const catalog = await transport.call("modelOptions", query, { signal: active });
      active.throwIfAborted();
      if (!isModelCatalog(catalog, query.to)) throw new Error("INVALID_MODEL_OPTIONS_REPLY");
      return catalog;
    };
    // Older callers can omit read_id. They still share the window lifetime.
    if (typeof id !== "string") return readUntilAborted(signal, read);
    if (models.has(id)) throw new Error("MODEL_OPTIONS_READ_IN_PROGRESS");
    const controller = new AbortController();
    models.set(id, controller);
    try {
      return await readUntilAborted(AbortSignal.any([signal, controller.signal]), read);
    } finally {
      models.delete(id);
    }
  }

  /** @param {Params["readRef"]} params */
  function readRef({ missing_as_null, ...params }) {
    return readUntilAborted(signal, async (active) => {
      if (!replayEvents) {
        const text = await transport.call("readRef", params, { signal: active });
        active.throwIfAborted();
        if (typeof text !== "string") throw new Error("INVALID_REFERENCE_REPLY");
        return text;
      }
      const missing = missing_as_null === true ? null : replayMissingReference;
      if (!isContentPath(params.path)) return missing;
      const digest = replayBlobDigest(params.path);
      let body;
      try {
        body = await readFile(params.path, { signal: active });
      } catch {
        active.throwIfAborted();
        return missing;
      }
      active.throwIfAborted();
      return decodeReferenceText(body, digest, params.sha256);
    }, deadline("reference"));
  }

  /**
   * @template T
   * @param {string} eventId
   * @param {(path: string) => T | Promise<T>} use
   * @returns {Promise<T>}
   */
  async function withVerifiedArtifact(eventId, use) {
    const changed = "文件内容已变化，哈希不匹配";
    const { path, stillMatches } = await readUntilAborted(signal, async (active) => {
      let event;
      if (replayEvents) {
        event = replayEvents().find((entry) => entry.id === eventId && isArtifactDelivery(entry));
      } else {
        const collab_id = selected();
        const reply = await transport.call("artifact", { event_id: eventId, collab_id }, { signal: active });
        if (isArtifactDelivery(reply, collab_id) && reply.id === eventId) event = reply;
      }
      active.throwIfAborted();
      if (!event) throw new Error("Unknown artifact");
      if (!isContentIdentity(event.data) || !isContentPath(event.data.path)) throw new Error(changed);
      const { path, sha256 } = event.data;
      const stillMatches = await verifyArtifactFile({ path, sha256 }, { signal: active });
      return { path, stillMatches };
    });
    // Keep the last version check adjacent to use. Opening is no longer a read.
    signal.throwIfAborted();
    if (!stillMatches?.()) throw new Error(changed);
    return use(path);
  }

  return {
    withVerifiedArtifact,
    handlers: {
      readRef,
      taskEvents,
      /** @param {Params["cancelTaskEvents"]} params */
      cancelTaskEvents({ read_id: id }) {
        if (typeof id === "string" && command?.id === id) command.controller.abort();
        return /** @type {const} */ ({ ok: true });
      },
      capabilities,
      modelOptions,
      /** @param {Params["cancelModelOptions"]} params */
      cancelModelOptions({ read_id: id }) {
        models.get(id)?.abort();
        return /** @type {const} */ ({ ok: true });
      },
    },
  };
}
