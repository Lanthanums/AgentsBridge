import { spawn } from "node:child_process";
import { isDirectRun } from "../../src/bridge/entrypoint.mjs";
import { launch } from "../../src/bridge/process.mjs";
import { fakeCliSpec } from "./fake-cli.mjs";

export function spawnFakeParent(cwd, pidFile) {
  return spawn(process.execPath, [import.meta.filename, pidFile], {
    cwd, windowsHide: true, stdio: "ignore",
  });
}

if (isDirectRun(import.meta)) {
  // Keep the owner alive until the crash test terminates it, independently of the worker.
  const [pidFile] = process.argv.slice(2);
  launch(fakeCliSpec(), [], {
    env: { FAKE_MODE: "tree", FAKE_PID_FILE: pidFile },
  });
  setInterval(() => {}, 10000);
}
