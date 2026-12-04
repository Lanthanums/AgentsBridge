import { EventEmitter } from "node:events";
import { killTree } from "../process.mjs";

export class Adapter extends EventEmitter {
  constructor(kind, spec, capabilities = {}) {
    super();
    this.kind = kind;
    this.spec = spec;
    this.capabilities = capabilities;
    this.sessionId = null;
    this.busy = false;
  }
  emitEvent(type, data = {}) {
    this.emit("event", { type, data });
  }
  get launchSpec() {
    this.verifyLaunch?.(this.spec);
    return this.spec;
  }
  async interrupt() {
    try {
      void Promise.resolve(this.notifyInterrupt?.()).catch(() => {});
    } catch {
      // The protocol operation can fail before returning a promise.
    }
    await this.destroy();
  }
  async destroy() {
    if (this.rpc) await this.rpc.destroy();
    if (this.child) await killTree(this.child);
  }
}
