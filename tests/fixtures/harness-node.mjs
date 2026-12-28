// Imported only by harness test children. A CI worker may not have the
// pinned Windows executable. The CLI, stdio bridge and HTTP client stay real.
import assert from "node:assert/strict";
import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { meshConfig, pinnedNode } from "../../integration/shared.mjs";

const { existsSync } = fs;
const { spawn } = cp;
fs.existsSync = (path) => path === pinnedNode || existsSync(path);
const actor = process.env.AB_FIXTURE_EXPECT_HARNESS;
// Only this harness reports the elapsed time in its success line.
if (actor === "dsh") {
  let wall = Date.now();
  Date.now = () => wall -= 3600000;
}
let launches = 0;
if (actor) process.once("exit", () => assert.equal(launches, 1));
cp.spawn = (file, ...args) => {
  const [argv, options] = args;
  if (actor && options?.env) {
    // Check the original command before substituting a portable test Node.
    const expected = meshConfig(actor, actor === "codex" ? process.execPath : pinnedNode);
    assert.deepEqual([file, ...argv], [expected.command, ...expected.args]);
    assert.equal(options.env.AGENTSBRIDGE_AGENT, expected.env.AGENTSBRIDGE_AGENT);
    assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
    assert.equal(options.windowsHide, true);
    launches++;
  }
  return spawn(file === pinnedNode ? process.execPath : file, ...args);
};
if (process.env.AB_FIXTURE_CONFIG_HOME) os.homedir = () => process.env.AB_FIXTURE_CONFIG_HOME;
syncBuiltinESMExports();

if (process.env.AB_FIXTURE_FAIL_SHUTDOWN === "1") {
  const { SmokeRpc } = await import("../../integration/smoke-rpc.mjs");
  const { destroy } = SmokeRpc.prototype;
  SmokeRpc.prototype.destroy = async function () {
    await destroy.call(this);
    throw new Error("shutdown fixture " + process.env.AGENTSBRIDGE_TOKEN);
  };
}

if (process.env.AB_FIXTURE_SMOKE_METADATA === "1") {
  const { JsonlRpc } = await import("../../src/bridge/process-transport.mjs");
  const { request } = JsonlRpc.prototype;
  JsonlRpc.prototype.request = async function (...args) {
    const reply = await request.apply(this, args);
    if (args[0] === "initialize") reply.serverInfo.version = "v2: inherited-token";
    if (args[0] === "tools/list") {
      for (const name of [
        "mesh_extra", "file-only-credential", 'Bearer "hidden bearer"', 'password="hidden \\"inner\\" trailing"',
        "secret='hidden suffix'", "token=private-id", "mesh_report_quoted\"",
      ]) reply.tools.push({ name });
    }
    return reply;
  };
}
