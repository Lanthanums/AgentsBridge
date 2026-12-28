import { launchNotice } from "./native-helpers.mjs";
import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { isJsonObject } from "./json-object.mjs";
import { asError, errorMessage, observeSafely } from "./system-errors.mjs";
import { createLineFramer } from "./line-framing.mjs";

const maxLineBytes = 8 * 1024 * 1024;

/** @typedef {import("node:child_process").ChildProcessWithoutNullStreams} WorkerProcess */

/**
 * @param {WorkerProcess} child
 * @param {(line: string) => void} onLine
 * @param {(line: string) => void} onErrorLine
 */
export function observeProcessLines(child, onLine, onErrorLine) {
  // All consumers already handle protocolError. Keep the pipe listeners
  // through close so a late error after cancellation cannot escape.
  /** @param {Error} error */
  const fail = (error) => child.emit("protocolError", error);
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", fail);

  /** @param {WorkerProcess["stdout"]} stream @param {(line: string) => void} receive */
  function observe(stream, receive) {
    const decoder = new StringDecoder("utf8");
    const framer = createLineFramer({
      maxBytes: maxLineBytes,
      onOverflow() {
        fail(new Error("JSONL line exceeds 8 MiB"));
      },
    });
    /** @param {string} line */
    const publish = (line) => receive(line.replace(/\r$/, ""));
    /** @param {string} text */
    const consume = (text) => {
      for (const line of framer.push(text)) publish(line);
    };
    stream.on("data", (chunk) => {
      if (!framer.overflowed) consume(decoder.write(chunk));
    });
    stream.on("end", () => {
      if (framer.overflowed) return;
      consume(decoder.end());
      const tail = framer.takeTail();
      if (tail) publish(tail);
    });
  }
  observe(child.stdout, onLine);
  observe(child.stderr, onErrorLine);
}

/**
 * @typedef {number | string | null} RpcId
 * @typedef {{jsonrpc?: string, id?: RpcId, method?: string, params?: unknown, result?: unknown, error?: unknown}} RpcFrame
 * @typedef {RpcFrame & {method: string, id: RpcId}} RpcRequest
 * @typedef {RpcFrame & {method: string, id?: never}} RpcNotification
 * @typedef {{raw: [RpcFrame], request: [RpcRequest], notification: [RpcNotification], dead: [Error], hostNotice: [string]}} RpcEvents
 * @typedef {{resolve(value: unknown): void, reject(error: Error): void, timer: NodeJS.Timeout,
 *   onResponse?(frame: RpcFrame): void}} PendingRequest
 */

/** @extends {EventEmitter<RpcEvents>} */
export class JsonlRpc extends EventEmitter {
  #child;
  /** @type {string[]} */
  #stderr = [];
  #next = 0;
  /** @type {Map<number, PendingRequest>} */
  #pending = new Map();
  /** @type {Set<PromiseWithResolvers<void>>} */
  #notifications = new Set();
  /** @type {Error | undefined} */
  #terminalError;

  /** @param {WorkerProcess} child @param {{strictJson?: boolean, stderrLimit?: number}} [options] */
  constructor(child, { strictJson = false, stderrLimit = Infinity } = {}) {
    super();
    this.#child = child;
    let stderrLength = 0;
    observeProcessLines(
      child,
      (line) => this.#receive(line, strictJson),
      (line) => {
        if (launchNotice(line) !== undefined && this.listenerCount("hostNotice")) {
          try { this.emit("hostNotice", line); }
          catch (error) { this.invalidate(asError(error, "HOST_NOTICE_FAILED")); }
          return;
        }
        if (stderrLength >= stderrLimit) return;
        const captured = line.slice(0, stderrLimit - stderrLength);
        stderrLength += captured.length + 1;
        this.#stderr.push(captured);
        if (this.#stderr.length > 100) this.#stderr.shift();
      },
    );
    /** @param {unknown} error */
    const fail = (error) => this.invalidate(error);
    this.#child.on("error", fail);
    this.#child.on("protocolError", fail);
    this.#child.on("close", (code) => this.confirmExit(code));
  }

  /** @param {string} line @param {boolean} strictJson */
  #receive(line, strictJson) {
    if (this.dead) return;
    /** @type {RpcFrame} */
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      if (strictJson && line.trim()) this.invalidate(new Error("RPC server emitted invalid JSON"));
      return;
    }
    if (!isJsonObject(frame)) return;

    this.#dispatchFrame("raw", line);
    if (this.dead) return;
    // Raw diagnostics may observe any object. Only notifications can drive
    // a turn or session. A request id belongs to the opposite direction.
    if (frame.method !== undefined) {
      if (typeof frame.method !== "string" || !frame.method) return;
      if (frame.id === undefined) this.#dispatchFrame("notification", line, frame);
      else if (frame.id === null || typeof frame.id === "number" || typeof frame.id === "string")
        this.#dispatchFrame("request", line, frame);
      return;
    }

    if (typeof frame.id !== "number") return;
    const request = this.#takeRequest(frame.id);
    if (!request) return;
    try {
      // Run before any later update in the same chunk. The hook owns a copy,
      // so it cannot replace the result or invent an error for the caller.
      request.onResponse?.(JSON.parse(line));
      if (this.#terminalError) request.reject(this.#terminalError);
      else if (frame.error) request.reject(new Error(JSON.stringify(frame.error)));
      else request.resolve(frame.result);
    } catch (error) {
      request.reject(this.#terminalError ?? asError(error, "RPC_RESPONSE_FAILED"));
    }
  }

  /** @param {"raw" | "notification" | "request"} stage @param {string} line @param {RpcFrame} [first] */
  #dispatchFrame(stage, line, first) {
    for (const listener of this.rawListeners(stage)) {
      if (this.dead) return;
      try {
        // Only the first routed consumer can take the original after routing.
        listener.call(this, first ?? JSON.parse(line));
        first = undefined;
      } catch (error) {
        // A partially delivered update cannot be reconciled on this stream.
        this.invalidate(error);
        return;
      }
    }
  }

  get child() { return this.#child; }
  get stderr() { return this.#stderr.slice(); }
  get next() { return this.#next; }
  get pendingCount() { return this.#pending.size; }

  get terminalError() {
    return this.#terminalError;
  }

  get dead() {
    return this.#terminalError !== undefined;
  }

  confirmExit(code = this.#child.exitCode) {
    this.invalidate(new Error(`CLI exited ${code}: ${this.#stderr.slice(-4).join("\n")}`));
  }

  /** @param {number} id */
  #takeRequest(id) {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    return pending;
  }

  /** @param {unknown} reason */
  invalidate(reason) {
    if (this.dead) return;
    const error = asError(reason, "RPC_TRANSPORT_FAILED");
    this.#terminalError = error;
    for (const id of this.#pending.keys()) this.#takeRequest(id)?.reject(error);
    for (const ack of this.#notifications) ack.reject(error);
    this.#notifications.clear();
    // A failing observer must not strand other waiters for this same exit.
    for (const listener of this.rawListeners("dead"))
      observeSafely(
        () => listener.call(this, error),
        (failure) => console.error("RPC terminal observer failed", errorMessage(failure) ?? "unknown failure"),
      );
  }

  /** @param {RpcFrame} message */
  #frame(message) {
    if (this.dead) throw this.#terminalError;
    let frame;
    try {
      frame = JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n";
    } catch (error) {
      throw this.#terminalError ?? asError(error, "RPC_SERIALIZATION_FAILED");
    }
    // Serialization can invoke caller-supplied methods.
    if (this.dead) throw this.#terminalError;
    return frame;
  }

  /** @param {string} frame @param {PromiseWithResolvers<void>} [ack] */
  #write(frame, ack) {
    let settled = false;
    /** @param {Error | null} [error] */
    const settle = (error) => {
      if (settled) return;
      settled = true;
      if (error != null) this.invalidate(error);
      else if (ack && this.#notifications.delete(ack)) ack.resolve();
    };
    try {
      this.#child.stdin.write(frame, settle);
    } catch (error) {
      settle(asError(error, "RPC_WRITE_FAILED"));
    }
  }

  /**
   * @param {string} method
   * @param {unknown} [params]
   * @param {number} [timeoutMs]
   * @param {{onResponse?(frame: RpcFrame): void}} [options]
   * @returns {Promise<unknown>}
   */
  request(method, params = {}, timeoutMs = 30000, { onResponse } = {}) {
    if (this.dead) return Promise.reject(this.#terminalError);
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      // A reply is valid only after encoding succeeds, even on reentry.
      const frame = this.#frame({ id, method, params });
      const timer = setTimeout(() => {
        this.#takeRequest(id)?.reject(new Error(`RPC timeout: ${method}`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer, onResponse });
      this.#write(frame);
    });
  }
  /** @param {string} method @param {unknown} [params] */
  async notify(method, params = {}) {
    // Only notifications settle on the native write itself.
    const frame = this.#frame({ method, params });
    /** @type {PromiseWithResolvers<void>} */
    const ack = Promise.withResolvers();
    this.#notifications.add(ack);
    this.#write(frame, ack);
    return ack.promise;
  }
  /** @param {RpcId} id @param {{result: unknown, error?: never} | {error: unknown, result?: never}} response */
  respond(id, response) {
    try {
      this.#write(this.#frame({ id, ...response }));
    } catch (error) {
      this.invalidate(error);
    }
  }
}
