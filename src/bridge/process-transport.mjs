import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { createLineFramer } from "./line-framing.mjs";

const maxLineBytes = 8 * 1024 * 1024;

export function observeProcessLines(child, onLine, onErrorLine) {
  for (const [stream, receive] of [
    [child.stdout, onLine],
    [child.stderr, onErrorLine],
  ]) {
    const decoder = new StringDecoder("utf8");
    const framer = createLineFramer({
      maxBytes: maxLineBytes,
      onOverflow() {
        child.emit("protocolError", new Error("JSONL line exceeds 8 MiB"));
      },
    });
    const publish = (line) => receive(line.replace(/\r$/, ""));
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
}

export class JsonlRpc extends EventEmitter {
  #writes = new Set();
  #terminalError;

  constructor(child, { strictJson = false, stderrLimit = Infinity } = {}) {
    super();
    this.next = 0;
    this.pending = new Map();
    this.stderr = [];
    this.child = child;
    let stderrLength = 0;
    observeProcessLines(
      child,
      (line) => {
        if (this.dead) return;
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          if (strictJson && line.trim())
            this.invalidate(new Error("RPC server emitted invalid JSON"));
          return;
        }
        if (!m || typeof m !== "object" || Array.isArray(m)) return;
        this.emit("raw", m);
        if (this.dead) return;
        if (m.id !== undefined && !m.method) {
          const p = this.pending.get(m.id);
          if (p) {
            this.pending.delete(m.id);
            clearTimeout(p.timer);
            try {
              // A response and later notifications can share the same stdout chunk.
              p.onResponse?.(m);
            } catch (error) {
              p.reject(this.#terminalError ?? error);
              return;
            }
            if (this.dead) {
              p.reject(this.#terminalError);
              return;
            }
            m.error
              ? p.reject(new Error(JSON.stringify(m.error)))
              : p.resolve(m.result);
          }
        } else this.emit("message", m);
      },
      (line) => {
        if (stderrLength >= stderrLimit) return;
        const captured = line.slice(0, stderrLimit - stderrLength);
        stderrLength += captured.length + 1;
        this.stderr.push(captured);
        if (this.stderr.length > 100) this.stderr.shift();
      },
    );
    const fail = (error) => this.invalidate(error);
    this.child.on("error", fail);
    this.child.stdin.on("error", fail);
    this.child.on("protocolError", fail);
    this.child.on("close", (code) => this.confirmExit(code));
  }

  get terminalError() {
    return this.#terminalError;
  }

  get dead() {
    return this.#terminalError !== undefined;
  }

  confirmExit(code = this.child.exitCode) {
    this.invalidate(new Error(`CLI exited ${code}: ${this.stderr.slice(-4).join("\n")}`));
  }

  invalidate(error) {
    if (this.dead) return;
    if (!(error instanceof Error)) error = new Error(String(error), { cause: error });
    this.#terminalError = error;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    for (const reject of this.#writes) reject(error);
    this.#writes.clear();
    this.emit("dead", error);
  }

  async #write(m) {
    if (this.dead) throw this.#terminalError;
    const frame = JSON.stringify(m) + "\n";
    // Serialization can invoke caller-supplied methods.
    if (this.dead) throw this.#terminalError;
    return new Promise((resolve, reject) => {
      this.#writes.add(reject);
      const settle = (error) => {
        if (!this.#writes.has(reject)) return;
        if (error) {
          this.invalidate(error);
        } else {
          this.#writes.delete(reject);
          resolve();
        }
      };
      try {
        this.child.stdin.write(frame, settle);
      } catch (error) {
        settle(error);
      }
    });
  }
  request(method, params = {}, timeoutMs = 30000, { onResponse } = {}) {
    if (this.dead) return Promise.reject(this.#terminalError);
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, onResponse });
      this.#write({ jsonrpc: "2.0", id, method, params }).catch((error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }
  notify(method, params = {}) {
    return this.#write({ jsonrpc: "2.0", method, params });
  }
  respond(id, response) {
    void this.#write({ jsonrpc: "2.0", id, ...response }).catch((error) =>
      this.invalidate(error),
    );
  }
}
