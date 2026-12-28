import { waitForStep } from "./verification-step.mjs";
import { isCommandPage } from "../src/desktop/desktop-replies.mjs";
import { decodeRpcRequest, decodeRpcResult } from "../src/bridge/rpc-protocol.mjs";
import { withAsyncCleanup } from "../src/bridge/system-errors.mjs";

// Capture the completed response, never a pending journal read. A hanging
// peer must not leave a request listener or a response override behind.
/**
 * @param {import("node:http").Server} server
 * @param {(request: ReturnType<typeof decodeRpcRequest>, payload: unknown, release: () => void) => boolean} hold
 * @param {(error: unknown) => void} fail
 */
function observeRpcReplies(server, hold, fail) {
  const owned = new DisposableStack();
  /** @type {import("node:http").RequestListener} */
  const observe = (request, response) => {
    if (request.method !== "POST" || request.url !== "/rpc") return;
    /** @type {Buffer[]} */
    const chunks = [];
    /** @param {Buffer} chunk */
    const collect = chunk => { chunks.push(chunk); };
    const end = response.end;
    const original = Object.getOwnPropertyDescriptor(response, "end");
    function detach() {
      request.off("data", collect);
      response.off("close", detach);
      if (response.end !== intercept) return;
      if (original) Object.defineProperty(response, "end", original);
      else Reflect.deleteProperty(response, "end");
    }
    /** @param {...unknown} args */
    function intercept(...args) {
      detach();
      let issued = false;
      function release() {
        if (issued) return;
        issued = true;
        if (!response.destroyed) Reflect.apply(end, response, args);
      }
      if (!owned.disposed && response.statusCode === 200) {
        try {
          if (hold(decodeRpcRequest(Buffer.concat(chunks)), args[0], release)) {
            owned.defer(release);
            return response;
          }
        } catch (error) {
          fail(error);
        }
      }
      release();
      return response;
    }
    owned.defer(detach);
    response.end = intercept;
    response.once("close", detach);
    request.on("data", collect);
  };
  server.prependListener("request", observe);
  return () => {
    server.off("request", observe);
    owned.dispose();
  };
}

// Delay the reply, not admission. The fixture bridge must have recorded
// uiClosed before the next collaboration asks for a window.
/**
 * @template T
 * @param {import("node:http").Server} server
 * @param {() => Promise<void>} close
 * @param {(retiringId: string) => Promise<T>} inspect
 */
export async function withHeldDesktopClose(server, close, inspect) {
  /** @type {PromiseWithResolvers<string>} */
  const arrived = Promise.withResolvers();
  let captured = false;
  let released = false;
  const stop = observeRpcReplies(server, ({ method, params }) => {
    if (captured || method !== "uiClosed") return false;
    const id = params.collab_id;
    if (typeof id !== "string" || !id) throw new Error("Missing retiring collaboration id");
    captured = true;
    arrived.resolve(id);
    return true;
  }, arrived.reject);
  const timer = setTimeout(() => arrived.reject(new Error("the closing window did not send its receipt request")), 5000);
  const closing = Promise.resolve().then(close).then(() => {
    if (!released) throw new Error("the window exited before its close receipt was released");
  });
  // A click can fail before there is a request. Observe the rejection now,
  // and always wait for the close attempt after releasing the response.
  void closing.catch(arrived.reject);
  return withAsyncCleanup(async () => inspect(await arrived.promise), async () => {
    clearTimeout(timer);
    released = true;
    try {
      stop();
    } finally {
      await closing;
    }
  });
}

/**
 * @typedef {{page: import("../src/projection").CommandPage, release: () => void}} HeldPage
 * @typedef {HeldPage | {error: unknown}} PageResult
 * @param {import("node:http").Server} server
 * @param {string} task
 * @param {"older" | "latest"} direction
 * @param {(reads: {next: (timeout: string) => Promise<HeldPage>, cursors: (number | undefined)[]}) => Promise<void>} verify
 */
export async function withCommandReplies(server, task, direction, verify) {
  /** @type {(number | undefined)[]} */
  const cursors = [];
  /** @type {PromiseWithResolvers<PageResult>[]} */
  const pages = [];
  let index = 0;
  /** @param {number} position */
  function slot(position) {
    return pages[position] ??= Promise.withResolvers();
  }
  /** @type {{error: unknown} | undefined} */
  let failure;
  const stop = observeRpcReplies(server, ({ method, params }, body, release) => {
    if (method !== "taskEvents" || params.task_id !== task || failure) return false;
    const before = params.before;
    if ((direction === "older") !== (before != null)) return false;
    if (typeof body !== "string" || (before != null && typeof before !== "number"))
      throw new Error("Invalid fixture command response");
    const page = decodeRpcResult(body, { ok: true, status: 200 }, "");
    if (!isCommandPage(page, { task_id: task, before: before ?? undefined }))
      throw new Error("Invalid fixture command page");
    slot(cursors.length).resolve({ page, release });
    cursors.push(before ?? undefined);
    return true;
  }, error => {
    failure ??= { error };
    slot(cursors.length).resolve(failure);
  });
  /** @param {string} timeout */
  async function next(timeout) {
    const result = await waitForStep(slot(index++).promise, timeout);
    if ("error" in result) throw result.error;
    return result;
  }
  await withAsyncCleanup(async () => {
    await verify({ next, cursors });
    if (failure) throw failure.error;
  }, stop);
}

/**
 * @typedef {{requested_at: number, headers_at?: number, status?: number, finished_at?: number,
 *   closed_at?: number, fixture_close_requested_at?: number}} StreamTiming
 */

// Paging holds requests before admission. More than one batch can be
// outstanding when a close interrupts an artifact read.
/** @param {import("node:http").Server} server */
export function controlDesktopRequests(server) {
  // EventEmitter erases listener signatures on inspection.
  const [handle, ...others] = /** @type {import("node:http").RequestListener[]} */ (server.listeners("request"));
  if (!handle || others.length) throw new Error("Expected one desktop fixture request handler");

  /** @type {Set<() => void>} */
  const releases = new Set();
  /** @type {ReturnType<typeof hold> | undefined} */
  let rpc;
  let restored = false;
  function hold() {
    if (restored) throw new Error("Desktop request handler already restored");
    /** @type {PromiseWithResolvers<void>} */
    const arrived = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const allowed = Promise.withResolvers();
    function release() {
      if (rpc?.control.release === release) rpc = undefined;
      if (stream?.control.release === release) stream = undefined;
      releases.delete(release);
      allowed.resolve();
    }
    releases.add(release);
    return { control: { arrived: arrived.promise, release }, wait() { arrived.resolve(); return allowed.promise; } };
  }
  /** @type {ReturnType<typeof hold> | undefined} */
  let stream = hold();
  /** @type {StreamTiming[]} */
  const streams = [];
  /** @type {{response: import("node:http").ServerResponse, timing: StreamTiming} | undefined} */
  let latest;

  function activeStream() {
    if (!latest || restored) return;
    const { response, timing } = latest;
    if (timing.status !== 200 || timing.fixture_close_requested_at !== undefined ||
        timing.closed_at !== undefined || timing.finished_at !== undefined ||
        response.destroyed || response.writableEnded) return;
    return latest;
  }

  /** @type {import("node:http").RequestListener} */
  const control = (request, response) => {
    let gate;
    if (request.url?.startsWith("/events?")) {
      gate = stream;
      /** @type {StreamTiming} */
      const timing = { requested_at: Date.now() };
      streams.push(timing);
      latest = { response, timing };
      const flushHeaders = response.flushHeaders;
      response.flushHeaders = function () {
        flushHeaders.call(this);
        timing.headers_at = Date.now();
        timing.status = response.statusCode;
      };
      response.once("finish", () => { timing.finished_at = Date.now(); });
      response.once("close", () => { timing.closed_at = Date.now(); });
    } else if (request.method === "POST" && request.url === "/rpc") {
      gate = rpc;
    }
    if (!gate) return handle.call(server, request, response);
    void gate.wait().then(() => {
      if (!response.destroyed) handle.call(server, request, response);
    });
  };
  server.off("request", handle);
  server.on("request", control);
  return {
    streams,
    firstStream: stream.control,
    holdRpc() {
      rpc = hold();
      return rpc.control;
    },
    // Resume new arrivals while previously captured batches remain on hold.
    allowRpc() { rpc = undefined; },
    disconnect() {
      const previous = activeStream();
      if (!previous) throw new Error("No active desktop event stream");
      const next = hold();
      stream = next;
      try {
        previous.timing.fixture_close_requested_at = Date.now();
        previous.response.end();
        return { ...next.control, reconnected: () => Boolean(activeStream()) };
      } catch (error) {
        next.control.release();
        throw error;
      }
    },
    restore() {
      if (restored) return;
      restored = true;
      server.off("request", control);
      server.on("request", handle);
      for (const release of releases) release();
    },
  };
}
