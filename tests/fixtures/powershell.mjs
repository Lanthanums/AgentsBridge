import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// The caller checks exit status and output, including deliberate failures.
export function runPowerShell(args, { cwd, env, timeout = 20000 } = {}) {
  const result = spawnSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args,
  ], { windowsHide: true, encoding: "utf8", timeout, cwd, env });
  assert.ifError(result.error);
  return result;
}
