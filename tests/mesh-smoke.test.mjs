import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fixtureHttpUrl } from "./fixtures/http.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { inspectMesh } from "../integration/mesh-smoke.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";
import { sourceVersion } from "../src/bridge/version.mjs";

const run = promisify(execFile);
const preload = new URL("./fixtures/harness-node.mjs", import.meta.url).href;

async function harness(t, { bind = false, failure = false } = {}) {
  const home = fixtureDirectory("ab-smoke-");
  const token = "file-only-credential";
  const calls = [];
  const build = sourceVersion();
  const url = await fixtureHttpUrl(t, async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const { method, params } = JSON.parse(data);
    calls.push({ method, params, auth: req.headers.authorization });
    let result;
    if (method === "ping") result = { build_id: build };
    else if (method === "scopeForProcess") {
      result = bind ? { url, token: "bound-grant", collab_id: "from-parent", epoch: 9 } : null;
    } else if (method === "capabilities") {
      if (failure) {
        res.end(JSON.stringify({ error: "fixture failure " + req.headers.authorization.slice(7) + " Bearer other-credential" }));
        return;
      }
      result = { cursor: { available: true }, dsh: { available: false }, kimi: { available: false } };
    } else res.statusCode = 400;
    res.end(JSON.stringify({ result }));
  });
  writeFileSync(join(home, "endpoint.json"), JSON.stringify({ url, token }));
  async function smoke(actor, args = [], env = {}) {
    return run(process.execPath, ["--import", preload, "integration/" + actor + "/smoke.mjs", ...args], {
      cwd: projectRoot, windowsHide: true, timeout: 25000,
      env: {
        ...process.env, AGENTSBRIDGE_HOME: home, AGENTSBRIDGE_NODE: join(home, "disabled"),
        AGENTSBRIDGE_URL: url, AGENTSBRIDGE_TOKEN: "inherited-token",
        AGENTSBRIDGE_AGENT: "wrong", AGENTSBRIDGE_COLLAB_ID: "inherited", AGENTSBRIDGE_EPOCH: "3",
        ...env,
      },
    });
  }
  return { calls, smoke, home };
}

test("Windows aliases cannot leak an old grant into a fresh session or replace Kimi's managed grant", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { home } = await harness(t);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^agentsbridge_/i.test(key)));
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", `
    import { freshSession, existingSessionEnvironment } from "./integration/mesh-smoke.mjs";
    const fresh = freshSession("dsh", "unmanaged").env;
    const scoped = freshSession("cursor", "scoped").env;
    const inherited = existingSessionEnvironment("kimi");
    const bindings = (env) => Object.keys(env).filter(k => /^agentsbridge_(?:url|token|collab_id|epoch)$/i.test(k));
    console.log(JSON.stringify({
      fresh: bindings(fresh).length,
      scoped: bindings(scoped).length,
      selected: scoped.AGENTSBRIDGE_TOKEN === "file-only-credential",
      retained: inherited.AGENTSBRIDGE_TOKEN === "managed" && inherited.AGENTSBRIDGE_URL === "local",
      depth: fresh.MESH_DEPTH,
    }));
  `], { cwd: projectRoot, windowsHide: true, timeout: 10000, env: {
    ...env, AGENTSBRIDGE_HOME: home, MESH_DEPTH: "2", agentsbridge_url: "local",
    agentsbridge_token: "managed", agentsbridge_collab_id: "old", agentsbridge_epoch: "4",
  } });
  assert.deepEqual(JSON.parse(stdout), { fresh: 0, scoped: 2, selected: true, retained: true, depth: "2" });
});

test("scoped harnesses preserve their report shapes and source credentials from the intended endpoint", async (t) => {
  const { smoke, calls } = await harness(t);
  const launch = (actor, args) => smoke(actor, args, { AB_FIXTURE_EXPECT_HARNESS: actor });
  const dsh = await launch("dsh", ["--mode", "scoped"]);
  assert.match(dsh.stdout, /initialize: ok[\s\S]*tools\/list: ok[\s\S]*mesh_status: ok[\s\S]*RESULT: PASS \(\d+ms\)/);
  assert.match(dsh.stdout, /did not mark the dsh CLI available/);
  const cursor = JSON.parse((await launch("cursor")).stdout);
  assert.equal(cursor.mode, "scoped");
  assert.equal(cursor.mesh_status.binding.actor, "cursor");
  assert.equal(cursor.mesh_status.binding.collab_id, null);
  assert.equal(cursor.mesh_status.cursor_available, true);
  assert.ok(!cursor.tools.names.includes("mesh_create"));
  const kimi = JSON.parse((await launch("kimi")).stdout);
  assert.equal(kimi.mesh_status.kimi_available, false);
  assert.equal(kimi.bridge_mode, "scoped_existing_bridge");
  assert.deepEqual(kimi.tools.names, cursor.tools.names);
  const codex = JSON.parse((await launch("codex")).stdout);
  assert.equal(codex.ok, true);
  assert.deepEqual(codex.tools, cursor.tools.names);
  await smoke("kimi", [], { AGENTSBRIDGE_URL: "", AGENTSBRIDGE_TOKEN: "" });
  assert.deepEqual(calls.map(c => [c.method, c.params.collab_id, c.auth]), [
    ["capabilities", undefined, "Bearer file-only-credential"],
    ["capabilities", undefined, "Bearer file-only-credential"],
    ["capabilities", "inherited", "Bearer inherited-token"],
    ["capabilities", "inherited", "Bearer inherited-token"],
    ["capabilities", "inherited", "Bearer file-only-credential"],
  ]);
});

for (const bind of [false, true]) {
  test("unmanaged smoke verifies process scope when present (binding " + bind + ")", async (t) => {
    const { smoke, calls } = await harness(t, { bind });
    const cursor = JSON.parse((await smoke("cursor", ["--mode=unmanaged"])).stdout);
    assert.equal(cursor.bridge_mode, bind ? "process_bound" : "unmanaged_ensure_bridge");
    assert.equal(cursor.tools.names.includes("mesh_create"), !bind);
    const dsh = await smoke("dsh", ["--mode", "unmanaged"]);
    assert.match(dsh.stdout, /RESULT: PASS/);
    assert.equal(dsh.stdout.includes("mesh_create"), !bind);
    assert.deepEqual(calls.filter(c => c.method === "scopeForProcess").map(c => c.params.agent), ["cursor", "dsh"]);
    const expected = bind ? ["Bearer bound-grant", "from-parent", 9] : ["Bearer file-only-credential", undefined, undefined];
    assert.deepEqual(calls.filter(c => c.method === "capabilities").map(c =>
      [c.auth, c.params.collab_id, c.params.epoch]), [expected, expected]);
  });
}

test("smoke usage failures keep CLI-specific exit codes and never contact the endpoint", async (t) => {
  const { smoke, calls } = await harness(t);
  for (const actor of ["cursor", "dsh"]) {
    assert.match((await smoke(actor, ["--help"])).stdout, /--mode unmanaged/);
    await assert.rejects(smoke(actor, ["--mode", "bad"]), { code: actor === "dsh" ? 2 : 1 });
  }
  assert.deepEqual(calls, []);
});

test("smoke failures keep useful diagnostics without leaking endpoint or bearer credentials or retrying", async (t) => {
  const { smoke, calls } = await harness(t, { failure: true });
  for (const actor of ["cursor", "dsh", "kimi", "codex"]) {
    const env = actor === "kimi" ? { AGENTSBRIDGE_TOKEN: "" } : {};
    await assert.rejects(smoke(actor, [], env), (error) => {
      assert.equal(error.code, 1);
      const output = error.stdout + error.stderr;
      assert.match(output, /fixture failure/);
      assert.doesNotMatch(output, /file-only-credential|inherited-token|other-credential/);
      return true;
    });
  }
  await assert.rejects(smoke("codex", [], { AGENTSBRIDGE_TOKEN: "", AGENTSBRIDGE_URL: "" }), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /fixture failure/);
    assert.doesNotMatch(error.stderr, /file-only-credential|other-credential/);
    return true;
  });
  assert.equal(calls.filter(c => c.method === "capabilities").length, 5);
  assert.equal(calls.filter(c => c.method === "scopeForProcess").length, 1);
});

test("scoped CLI modes never downgrade to an unmanaged bridge with an incomplete endpoint", async (t) => {
  const { smoke, calls, home } = await harness(t);
  writeFileSync(join(home, "endpoint.json"), JSON.stringify({ url: "http://127.0.0.1", token: "" }));
  for (const actor of ["dsh", "cursor", "kimi"]) {
    const args = actor === "kimi" ? [] : ["--mode=scoped"];
    await assert.rejects(smoke(actor, args, { AGENTSBRIDGE_TOKEN: "" }), (error) => {
      assert.equal(error.code, actor === "dsh" ? 2 : 1);
      assert.match(error.stderr, /endpoint.json/);
      return true;
    });
  }
  assert.deepEqual(calls, []);
});

const base = ["mesh_send", "mesh_check", "mesh_deliver", "mesh_progress", "mesh_complete"];
const managed = [...base, "mesh_wait", "mesh_decision", "mesh_status"];
const review = [...managed, "mesh_review", "mesh_new"];

function rpc(names, status, overrides = {}) {
  return {
    async notify() {},
    async destroy() {},
    async request(method) {
      if (Object.hasOwn(overrides, method)) return overrides[method];
      if (method === "initialize")
        return { protocolVersion: "2024-11-05", serverInfo: { name: "agentsbridge-mesh" } };
      if (method === "tools/list") return { tools: names.map(name => ({ name })) };
      assert.equal(method, "tools/call");
      return { content: [{ type: "text", text: JSON.stringify(status) }] };
    },
  };
}

test("smoke contracts keep distinct minima, reject leaked owner tools and validate filtered lists", async () => {
  assert.deepEqual((await inspectMesh(rpc(base), "codex")).names, base);
  await inspectMesh(rpc(managed, { kimi: { available: true } }), "kimi");
  await assert.rejects(inspectMesh(rpc([...managed, "mesh_create"]), "kimi"), /exposed mesh_create/);
  for (const actor of ["dsh", "cursor"]) {
    const scoped = { mode: "scoped" };
    await assert.rejects(inspectMesh(rpc(managed), actor, scoped), /tools\/list.*mesh_review/);
    await assert.rejects(inspectMesh(rpc([...review, "mesh_create"]), actor, scoped), /exposed mesh_create/);
    await assert.rejects(inspectMesh(rpc(review, {}), actor, { mode: "unmanaged" }), /process-based scope/);
    const result = await inspectMesh(rpc(review, { [actor]: { available: false } }), actor, scoped);
    assert.deepEqual(result.extra, ["mesh_new"]);
  }
});

test("a probe cannot succeed before cleanup or mask a failed handshake with a secondary rejection", async () => {
  const names = ["mesh_send", "mesh_check", "mesh_deliver", "mesh_progress", "mesh_complete"];
  let attempts = 0;
  const client = {
    async request(method) {
      return method === "tools/list" ? { tools: names.map(name => ({ name })) } : {};
    },
    async notify() {},
    async destroy() { attempts++; throw new Error("cannot stop"); },
  };
  await assert.rejects(inspectMesh(client, "codex"), /\[cleanup\] cannot stop/);
  for (const value of [null, undefined, { get message() { throw new Error("getter"); } }]) {
    client.request = async () => { throw value; };
    await assert.rejects(inspectMesh(client, "codex"), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.message, /\[initialize\] MCP request failed[\s\S]*\[cleanup\] cannot stop/);
      assert.equal(error.errors[0].cause, value);
      return true;
    });
  }
  assert.equal(attempts, 4);
});

test("every CLI waits for shutdown before reporting success and redacts cleanup diagnostics", async (t) => {
  const { smoke, calls } = await harness(t);
  for (const actor of ["codex", "kimi", "cursor", "dsh"]) {
    await assert.rejects(smoke(actor, [], { AB_FIXTURE_FAIL_SHUTDOWN: "1" }), (error) => {
      const output = error.stdout + error.stderr;
      assert.equal(error.code, 1);
      assert.match(output, /\[cleanup\] shutdown fixture/);
      assert.doesNotMatch(output, /RESULT: PASS|"ok": true|inherited-token/);
      return true;
    });
  }
  assert.equal(calls.filter(call => call.method === "capabilities").length, 4);
});

test("process-bound smoke errors cannot publish a child-only grant", async (t) => {
  const { smoke, calls } = await harness(t, { bind: true, failure: true });
  for (const actor of ["dsh", "cursor"]) {
    await assert.rejects(smoke(actor, ["--mode", "unmanaged"]), (error) => {
      assert.equal(error.code, 1);
      const output = error.stdout + error.stderr;
      assert.match(output, /fixture failure/);
      assert.doesNotMatch(output, /bound-grant|file-only-credential|inherited-token|other-credential/);
      return true;
    });
  }
  assert.equal(calls.filter(c => c.method === "capabilities" && c.auth === "Bearer bound-grant").length, 2);
});

test("invalid smoke replies are attributed to their stage without quoting unchecked payloads", async () => {
  const tools = review.map(name => ({ name }));
  for (const [method, value, stage] of [
    ["initialize", null, "initialize"],
    ["initialize", { protocolVersion: ["private"], serverInfo: { name: "agentsbridge-mesh" } }, "initialize"],
    ["initialize", { protocolVersion: "v", serverInfo: { name: "private" } }, "initialize"],
    ["initialize", { protocolVersion: "v", serverInfo: { name: "agentsbridge-mesh", version: {} } }, "initialize"],
    ["tools/list", { tools: [...tools, { name: {} }] }, "tools/list"],
    ["tools/list", { tools: [...tools, { name: "   " }] }, "tools/list"],
    ["tools/list", { tools: [...tools, null] }, "tools/list"],
    ["tools/call", { content: [{ type: "text", text: "private data" }] }, "mesh_status"],
    ["tools/call", { content: [{ type: "text", text: "{}" }], isError: 0 }, "mesh_status"],
    ["tools/call", { content: [{ type: "text", text: '{"mesh":{"epoch":{"secret":"private"}}}' }] }, "mesh_status"],
  ]) {
    await assert.rejects(inspectMesh(rpc(review, {}, { [method]: value }), "dsh"), (error) => {
      assert.ok(error.message.startsWith("[" + stage + "] "), error.message);
      assert.doesNotMatch(error.message, /private|Cannot read|not a function/);
      return true;
    });
  }
  // Codex requires a real transport result but no provider inventory or server identity.
  await inspectMesh(rpc(base, null, { initialize: {}, "tools/call": {} }), "codex");
  await assert.rejects(inspectMesh(rpc(base, null, { "tools/call": null }), "codex"), /mesh_status/);
  await assert.rejects(inspectMesh(rpc(base, null, { "tools/call": { isError: true } }), "codex"), /mesh_status failed/);
});

test("the smoke report owns its metadata, limits binding fields and keeps distinct CLI inventories", async () => {
  const mesh = { actor: "cursor", binding: "explicit", collab_id: null, epoch: null, delegate_depth: 0 };
  const status = {
    cursor: { available: true, path: "private" }, kimi: { available: false },
    custom: {}, mesh: { ...mesh, extra: "private" },
  };
  const init = {
    protocolVersion: "v", serverInfo: { name: "agentsbridge-mesh", version: "1", secret: "private" },
  };
  const report = await inspectMesh(rpc(review, status, { initialize: init }), "cursor", {
    mode: "scoped",
    onInitialized(value) { value.serverInfo.name = "edited"; },
    onTools(names, extra) { names.splice(0); extra.push("injected"); },
  });
  assert.deepEqual(report.names, review);
  assert.deepEqual(report.extra, ["mesh_new"]);
  assert.deepEqual(report.initialized.serverInfo, { name: "agentsbridge-mesh", version: "1" });
  assert.deepEqual(report.status.mesh, mesh);
  assert.deepEqual(report.status.registered, ["cursor", "kimi"]);
  assert.deepEqual(report.status.available, ["cursor"]);
  assert.equal(report.status.actorAvailable, true);
  assert.doesNotMatch(JSON.stringify(report), /private/);
  const dsh = await inspectMesh(rpc(review, { ...status, mesh: { binding: "process" } }), "dsh");
  assert.deepEqual(dsh.status.registered, ["cursor", "kimi", "custom", "mesh"]);
  assert.equal(dsh.status.actorAvailable, false);
});

test("a successful CLI redacts metadata before rendering progress text or machine-readable JSON", async (t) => {
  const { smoke, calls } = await harness(t);
  for (const actor of ["codex", "kimi", "cursor", "dsh"]) {
    const { stdout, stderr } = await smoke(actor, [], { AB_FIXTURE_SMOKE_METADATA: "1" });
    assert.doesNotMatch(stdout + stderr, /inherited-token|file-only-credential|hidden|inner|trailing|suffix|private-id/);
    assert.match(stdout, /\[redacted\]/);
    if (actor === "dsh") {
      assert.match(stdout, /mesh_extra[\s\S]*RESULT: PASS/);
    } else {
      const report = JSON.parse(stdout);
      assert.equal(report.ok, true);
      assert.equal(report.server.version, "v2: [redacted]");
      assert.equal((report.tools.names ?? report.tools).at(-1), 'mesh_report_quoted"');
    }
  }
  assert.equal(calls.filter(call => call.method === "capabilities").length, 4);
});

test("diagnostics handle rotated tokens, quoted secrets and opaque failures without reading their coercions", async (t) => {
  const { home } = await harness(t);
  const { stdout, stderr } = await run(process.execPath, ["--input-type=module", "-e", `
    import { outputFilter } from "./integration/mesh-smoke.mjs";
    const redact = outputFilter("previous-grant");
    const opaque = Proxy.revocable({}, {});
    opaque.revoke();
    const text = [
      "previous-grant", "file-only-credential", "parent-grant",
      'SECRET="hidden value"', "Authorization: Bearer sensitive", 'Password = "unterminated tail',
    ];
    console.log(JSON.stringify([redact(opaque.proxy), ...text.map(redact)]));
  `], {
    cwd: projectRoot, windowsHide: true, timeout: 10000,
    env: { ...process.env, AGENTSBRIDGE_HOME: home, AGENTSBRIDGE_TOKEN: "parent-grant" },
  });
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), [
    "MCP smoke failed.", "[redacted]", "[redacted]", "[redacted]",
    "SECRET=[redacted]", "Authorization: Bearer [redacted]", "Password = [redacted]",
  ]);
});

for (const actor of ["codex", "cursor", "dsh", "kimi"]) {
  test("importing the " + actor + " smoke entry never contacts a bridge or launches a process", async () => {
    const home = fixtureDirectory("ab-smoke-import-");
    const path = new URL("../integration/" + actor + "/smoke.mjs", import.meta.url).href;
    const script = `
      import child from "node:child_process";
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const read = fs.readFileSync;
      fs.readFileSync = (file, ...args) => {
        if (String(file).endsWith("endpoint.json")) process.exit(41);
        return read(file, ...args);
      };
      child.spawn = () => process.exit(42);
      globalThis.fetch = () => process.exit(43);
      syncBuiltinESMExports();
      await import(${JSON.stringify(path)});
    `;
    const { stdout, stderr } = await run(process.execPath, ["--input-type=module", "--eval", script], {
      cwd: home, windowsHide: true, timeout: 10000,
      env: { ...process.env, AGENTSBRIDGE_HOME: home, AGENTSBRIDGE_URL: "http://127.0.0.1:1", AGENTSBRIDGE_TOKEN: "fixture" },
    });
    assert.equal(stdout, "");
    assert.equal(stderr, "");
  });
}
