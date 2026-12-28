import { spawn } from "node:child_process";
import { JsonlRpc } from "../src/bridge/process-transport.mjs";
import { asError } from "../src/bridge/system-errors.mjs";
import { mcpScript } from "../src/bridge/discover.mjs";

export class SmokeRpc extends JsonlRpc {
  #closed = false;
  /** @type {Promise<void> | undefined} */
  #closing;

  /**
   * @param {string} command
   * @param {{cwd?: string, env: NodeJS.ProcessEnv, strictJson?: boolean, stderrLimit?: number}} options
   */
  constructor(command, { cwd, env, strictJson = false, stderrLimit = 8000 }) {
    const child = spawn(command, [mcpScript], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    super(child, { strictJson, stderrLimit });
    child.once("close", () => { this.#closed = true; });
  }

  #waitForClose() {
    if (this.#closed) return true;
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.child.off("close", finish);
        resolve(false);
      }, 1500);
      this.child.once("close", finish);
    });
  }

  destroy() {
    // Register the shared result before end() can reenter the caller.
    return this.#closing ??= Promise.resolve().then(() => this.#shutdown());
  }

  async #shutdown() {
    if (this.#closed) return;
    const { child } = this;
    let failure;
    try {
      child.stdin.end();
      if (await this.#waitForClose()) return;
    } catch (reason) {
      failure = asError(reason, "SMOKE_EOF_FAILED");
    }
    // Direct children have no dedicated process group or native job host.
    if (!this.#closed && child.exitCode === null && !child.signalCode) {
      try {
        child.kill("SIGKILL");
      } catch (reason) {
        failure ??= asError(reason, "SMOKE_KILL_FAILED");
      }
    }
    if (!(await this.#waitForClose())) {
      const error = new Error("SMOKE_EXIT_UNCONFIRMED", { cause: failure });
      this.invalidate(error);
      child.unref();
      for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.destroy();
      throw error;
    }
    if (failure) throw failure;
  }
}
