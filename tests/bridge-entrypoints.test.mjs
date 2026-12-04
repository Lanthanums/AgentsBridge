import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);

async function runClient(t, script, { args = [], input = "", bindProcess = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), "ab-entrypoint-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, AGENTSBRIDGE_HOME: home };
  delete env.AGENTSBRIDGE_URL;
  delete env.AGENTSBRIDGE_TOKEN;
  const hook = `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { sourceVersion } from ${JSON.stringify(new URL("../src/bridge/version.mjs", import.meta.url).href)};
    const verified = { url: "http://127.0.0.1:52001", token: "verified" };
    const replacement = { url: "http://127.0.0.1:52002", token: "replacement" };
    const scoped = { url: verified.url, token: "scoped", collab_id: "fixture", epoch: 3 };
    const installation = ${script.endsWith("/prepare-install.mjs")};
    const bindProcess = ${bindProcess};
    const installedPid = 32001;
    const endpointFile = join(process.env.AGENTSBRIDGE_HOME, "endpoint.json");
    writeFileSync(endpointFile, JSON.stringify(verified));
    let checkedAncestry = false;
    globalThis.fetch = async (url, request) => {
      const target = url.startsWith(verified.url) ? "verified" : "replacement";
      const authority = request.headers.Authorization;
      if (url.includes("/events?")) {
        return new Response(JSON.stringify({ type: "fixture", target, authority }) + "\\n");
      }
      const { method, params } = JSON.parse(request.body);
      if (installation && (target !== "verified" || authority !== "Bearer verified")) {
        throw new Error("the request did not target the installed fixture");
      }
      let result = { target, authority, params };
      if (method === "ping") {
        if (bindProcess || checkedAncestry) writeFileSync(endpointFile, JSON.stringify(replacement));
        result = { build_id: sourceVersion(), pid: installedPid };
      } else if (method === "scopeForProcess") {
        checkedAncestry = true;
        result = target === "verified" && bindProcess ? scoped : null;
      } else if (installation && method === "snapshot") {
        result = { collaborations: [] };
      } else if (installation && method === "shutdown") {
        process.kill = (pid, signal) => {
          if (pid !== installedPid || signal !== 0) process.exit(42);
          throw new Error("fixture process has already exited");
        };
      }
      return new Response(JSON.stringify({ result }));
    };
  `;
  const preload = join(home, "preload.mjs");
  writeFileSync(preload, hook);
  const running = execute(process.execPath, [
    "--import", pathToFileURL(preload).href,
    fileURLToPath(new URL(script, import.meta.url)), ...args,
  ], { env, windowsHide: true, timeout: 5000 });
  running.child.stdin.end(input);
  const { stdout } = await running;
  return JSON.parse(stdout);
}

test("the CLI sends the command to the bridge whose build it verified", async (t) => {
  const reply = await runClient(t, "../scripts/mesh.mjs", { args: ["snapshot"] });
  assert.deepEqual(reply, { target: "verified", authority: "Bearer verified", params: {} });
});

test("the CLI opens its event stream on the bridge whose build it verified", async (t) => {
  const event = await runClient(t, "../scripts/mesh.mjs", { args: ["subscribe"] });
  assert.deepEqual(event, { type: "fixture", target: "verified", authority: "Bearer verified" });
});

const statusRequest = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "mesh_status", arguments: {} },
}) + "\n";

test("MCP derives scoped credentials from the verified bridge at startup", async (t) => {
  const response = await runClient(t, "../src/bridge/mcp.mjs", { input: statusRequest });
  const status = JSON.parse(response.result.content[0].text);
  assert.equal(status.target, "verified");
  assert.equal(status.authority, "Bearer scoped");
  assert.equal(status.mesh.binding, "process");
  assert.deepEqual(status.params, { collab_id: "fixture", epoch: 3 });
});

test("unmanaged MCP calls stay with the bridge freshly verified for that request", async (t) => {
  const response = await runClient(t, "../src/bridge/mcp.mjs", {
    input: statusRequest,
    bindProcess: false,
  });
  const status = JSON.parse(response.result.content[0].text);
  assert.equal(status.target, "verified");
  assert.equal(status.authority, "Bearer verified");
  assert.equal(status.mesh.binding, "unmanaged");
});

test("installation preflight preserves and stops the bridge it inspected", async (t) => {
  const status = await runClient(t, "../scripts/prepare-install.mjs");
  assert.deepEqual(status, { bridge: "preserved and stopped", pid: 32001 });
});
