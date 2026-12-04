import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { JsonlRpc } from "../src/bridge/process-transport.mjs";
import { bridgeScript } from "./shared.mjs";

export class SmokeRpc extends JsonlRpc {
  #closed;

  constructor(command, { cwd, env, strictJson = false, stderrLimit = 8000 }) {
    const child = spawn(command, [bridgeScript], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    super(child, { strictJson, stderrLimit });
    this.#closed = new Promise((resolve) => child.once("close", () => resolve(true)));
  }

  async #waitForClose() {
    const timeout = new AbortController();
    try {
      return await Promise.race([this.#closed, delay(1500, false, { signal: timeout.signal })]);
    } finally {
      timeout.abort();
    }
  }

  async close() {
    this.child.stdin.end();
    if (await this.#waitForClose()) return;
    this.child.kill();
    await this.#waitForClose();
  }
}
