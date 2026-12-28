import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { childEnvironment, desktopEnvironment, workerEnvironment } from "../src/bridge/launch-environment.mjs";
import { normalizeRouting } from "../src/bridge/routing.mjs";
import { normalizeExecution, workerKinds } from "../src/bridge/agents.mjs";

const execute = promisify(execFile);

test("launch environments apply deletions before handing strings to process and desktop launchers", async () => {
  const first = { AB_KEEP: "first", AB_DROP: "inherited", AB_EMPTY: "old" };
  const last = { AB_KEEP: "final", AB_DROP: undefined, AB_EMPTY: "" };
  const env = childEnvironment(first, last);
  assert.equal(Object.hasOwn(env, "AB_DROP"), false);
  assert.equal(env.AB_EMPTY, "");
  assert.equal(env.AB_KEEP, "final");
  assert.equal(first.AB_DROP, "inherited");
  for (const launch of [env, desktopEnvironment("profile"), workerEnvironment(last)])
    assert.ok(Object.values(launch).every((value) => typeof value === "string"));
  const child = await execute(process.execPath, ["-e", `
    const { AB_KEEP, AB_DROP, AB_EMPTY } = process.env;
    console.log(JSON.stringify({ AB_KEEP, AB_DROP, AB_EMPTY }));
  `], { env, windowsHide: true });
  assert.deepEqual(JSON.parse(child.stdout), { AB_KEEP: "final", AB_EMPTY: "" });
});

test("entry detection handles escaped paths with and without import.meta.main", async () => {
  const root = fixtureDirectory("ab-main-");
  const script = join(root, "脚本 #50%.mjs");
  const helper = new URL("../src/bridge/entrypoint.mjs", import.meta.url).href;
  writeFileSync(script, `
    import { isDirectRun } from ${JSON.stringify(helper)};
    const { url } = import.meta;
    console.log(JSON.stringify([isDirectRun(import.meta), isDirectRun({ url }), isDirectRun({ main: false, url })]));
  `);
  const direct = await execute(process.execPath, [script], { windowsHide: true });
  assert.deepEqual(JSON.parse(direct.stdout), [true, true, false]);
  const imported = await execute(process.execPath, [
    "--input-type=module", "--eval", `import ${JSON.stringify(pathToFileURL(script).href)}`, "--", script,
  ], { windowsHide: true });
  assert.deepEqual(JSON.parse(imported.stdout), [false, false, false]);
});

async function runClient(script, {
  args = [], input = "", bindProcess = true, environment, lines = false, statusFault, traceMethods = false, importOnly = false,
} = {}) {
  const home = fixtureDirectory("ab-entrypoint-");
  const env = childEnvironment({
    AGENTSBRIDGE_HOME: home, AGENTSBRIDGE_URL: undefined, AGENTSBRIDGE_TOKEN: undefined,
  });
  for (const key of Object.keys(env)) if (/^FIXTURE_/i.test(key)) delete env[key];
  Object.assign(env, environment);
  const hook = `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { sourceVersion } from ${JSON.stringify(new URL("../src/bridge/version.mjs", import.meta.url).href)};
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    if (process.env.FIXTURE_MCP_VERSION) {
      const read = fs.readFileSync;
      fs.readFileSync = (file, ...args) => file instanceof URL &&
          file.href === ${JSON.stringify(new URL("../package.json", import.meta.url).href)}
        ? JSON.stringify({ version: process.env.FIXTURE_MCP_VERSION }) : read(file, ...args);
      syncBuiltinESMExports();
    }
    const verified = { url: "http://127.0.0.1:52001", token: "verified" };
    const replacement = { url: "http://127.0.0.1:52002", token: "replacement" };
    const scoped = { url: verified.url, token: "scoped", collab_id: "fixture", epoch: 3 };
    const installation = ${script.endsWith("/prepare-install.mjs")};
    const bindProcess = ${bindProcess};
    const statusFault = ${JSON.stringify(statusFault)};
    const installedPid = 32001;
    const endpointFile = join(process.env.AGENTSBRIDGE_HOME, "endpoint.json");
    const installPing = process.env.FIXTURE_INSTALL_PING;
    if (process.env.FIXTURE_PROFILE_PID) verified.pid = Number(process.env.FIXTURE_PROFILE_PID);
    if (installPing !== "absent") writeFileSync(endpointFile, JSON.stringify(verified));
    if (process.env.FIXTURE_SERVICE_LOCK === "held") {
      const { bridgePipe } = await import(${JSON.stringify(new URL("../src/bridge/paths.mjs", import.meta.url).href)});
      const { createServer } = await import("node:net");
      const { once } = await import("node:events");
      const server = createServer(peer => peer.destroy());
      await once(server.listen(bridgePipe), "listening");
      server.unref();
    }
    let checkedAncestry = false, preserveSignal;
    globalThis.fetch = async (url, request) => {
      if (process.env.FIXTURE_DENY_FETCH) process.exit(42);
      const target = url.startsWith(verified.url) ? "verified" : "replacement";
      const authority = request.headers.Authorization;
      if (url.includes("/events?")) {
        const query = new URL(url).searchParams;
        const event = { type: "fixture", target, authority };
        if (!process.env.FIXTURE_NO_SEQUENCE) event.seq = Number(query.get("after")) + 1;
        if (query.has("collab_id")) event.collab_id = query.get("collab_id");
        return new Response('{"type":"heartbeat"}\\n' + JSON.stringify(event) + "\\n");
      }
      const { method, params } = JSON.parse(request.body);
      if (installation && (target !== "verified" || authority !== "Bearer verified")) {
        throw new Error("the request did not target the installed fixture");
      }
      let result = { target, authority, params };
      if (${traceMethods}) result.method = method;
      if (method === "ping") {
        if (bindProcess || checkedAncestry) writeFileSync(endpointFile, JSON.stringify(replacement));
        if (installPing === "unexpected") throw new Error("unexpected ping");
        if (installPing === "refused")
          throw new TypeError("connection refused", { cause: { code: "ECONNREFUSED" } });
        if (installPing === "transport-enoent")
          throw Object.assign(new Error("transport unavailable"), { code: "ENOENT" });
        result = installPing ? JSON.parse(installPing) : { build_id: sourceVersion(), pid: installedPid };
      } else if (method === "scopeForProcess") {
        checkedAncestry = true;
        result = target === "verified" && bindProcess ? scoped : null;
        if (process.env.FIXTURE_BINDING) result = JSON.parse(process.env.FIXTURE_BINDING);
      } else if (method === "capabilities") {
        if (statusFault === "unexpected") process.exit(43);
        if (statusFault === "opaque") throw null;
        if (statusFault === "array") result = [];
        if (statusFault === "missing") result = undefined;
      } else if (installation && method === "snapshot") {
        if (process.env.FIXTURE_REFUSE_SNAPSHOT) throw new Error("Unexpected snapshot");
        preserveSignal = request.signal;
        result = JSON.parse(process.env.FIXTURE_SNAPSHOT ?? '{"collaborations":[]}');
      } else if (installation && method === "shutdown") {
        if (process.env.FIXTURE_REFUSE_SHUTDOWN) throw new Error("Unexpected shutdown");
        if (process.env.FIXTURE_CHECK_PRESERVE &&
            (!preserveSignal || request.signal !== preserveSignal || params.preserve !== true || params.cancel))
          throw new Error("Expected one bounded preserve operation");
        result = JSON.parse(process.env.FIXTURE_SHUTDOWN ?? '{"ok":true}');
        let running = process.env.FIXTURE_LATE_EXIT;
        process.kill = (pid, signal) => {
          if (pid !== installedPid || signal !== 0) process.exit(42);
          if (running) {
            running = false;
            const adjusted = Date.now() + 3600000;
            Date.now = () => adjusted;
            return true;
          }
          if (process.env.FIXTURE_PID_ERROR || process.env.FIXTURE_SERVICE_LOCK) {
            const deadline = performance.now() + 6000;
            performance.now = () => deadline;
          }
          throw Object.assign(new Error("fixture probe"), { code: process.env.FIXTURE_PID_ERROR || "ESRCH" });
        };
        if (process.env.FIXTURE_EMPTY_RECEIPT) return new Response("{}");
      }
      return new Response(JSON.stringify({ result }));
    };
  `;
  const preload = join(home, "preload.mjs");
  writeFileSync(preload, hook);
  const entry = new URL(script, import.meta.url);
  const invocation = importOnly
    ? ["--input-type=module", "--eval", `await import(${JSON.stringify(entry.href)});console.log('{"imported":true}')`, "--", fileURLToPath(entry), ...args]
    : [fileURLToPath(entry), ...args];
  const running = execute(process.execPath, [
    "--import", pathToFileURL(preload).href,
    ...invocation,
  ], { env, windowsHide: true, timeout: 5000 });
  running.child.stdin.end(input);
  const { stdout } = await running;
  if (lines) return stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
  return JSON.parse(stdout);
}

for (const inherited of [false, true]) {
  test("MCP imports neither resolve the bridge nor consume stdin (inherited: " + inherited + ")", async () => {
    const environment = {
      FIXTURE_DENY_FETCH: "1",
      ...(inherited && { AGENTSBRIDGE_URL: "http://127.0.0.1:52001", AGENTSBRIDGE_TOKEN: "fixture" }),
    };
    const reply = await runClient("../src/bridge/mcp.mjs", {
      importOnly: true, input: '{"id":1,"method":"ping"}\n', environment,
    });
    assert.deepEqual(reply, { imported: true });
  });
}

test("the CLI sends the command to the bridge whose build it verified", async () => {
  const reply = await runClient("../scripts/mesh.mjs", { args: ["snapshot"] });
  assert.deepEqual(reply, { target: "verified", authority: "Bearer verified", params: {} });
});

test("importing the CLI and rejecting invalid input cannot start or reload the bridge", async () => {
  const environment = { FIXTURE_DENY_FETCH: "1" };
  assert.deepEqual(await runClient("../scripts/mesh.mjs", { importOnly: true, environment }), { imported: true });
  for (const [args, diagnostic] of [
    [["snapshot", "{private-input"], "INVALID_RPC_PARAMS"],
    [["snapshot", "[]"], "INVALID_RPC_PARAMS"],
    [["subscribe", "null"], "INVALID_RPC_PARAMS"],
    [["subscribe", '{"after":"1&another=2"}'], "INVALID_EVENT_CURSOR"],
    [["subscribe", '{"after":false}'], "INVALID_EVENT_CURSOR"],
    [["subscribe", '{"collab_id":["other"]}'], "INVALID_SUBSCRIPTION_SCOPE"],
  ]) {
    await assert.rejects(runClient("../scripts/mesh.mjs", { args, environment }), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, new RegExp(diagnostic));
      assert.doesNotMatch(error.stderr, /private-input/);
      return true;
    });
  }
});

test("the CLI rejects a non-heartbeat without a sequence", async () => {
  await assert.rejects(runClient("../scripts/mesh.mjs", {
    args: ["subscribe"], environment: { FIXTURE_NO_SEQUENCE: "1" },
  }), (error) => {
    assert.equal(error.stdout, "");
    assert.match(error.stderr, /INVALID_EVENT_STREAM_FRAME/);
    return true;
  });
});

test("the CLI opens its event stream on the bridge whose build it verified", async () => {
  const event = await runClient("../scripts/mesh.mjs", { args: ["subscribe"] });
  assert.deepEqual(event, { type: "fixture", seq: 1, target: "verified", authority: "Bearer verified" });
  const scoped = await runClient("../scripts/mesh.mjs", {
    args: ["subscribe", JSON.stringify({ after: "8", collab_id: "group/一" })],
  });
  assert.deepEqual(scoped, {
    type: "fixture", seq: 9, collab_id: "group/一", target: "verified", authority: "Bearer verified",
  });
});

const statusRequest = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "mesh_status", arguments: {} },
}) + "\n";

test("malformed MCP frames and notifications leave the next stdio request usable", async () => {
  const input = [
    "{", "null", "[]", "42",
    JSON.stringify({ id: ["bad"], method: "ping" }),
    JSON.stringify({ id: "bad-method", method: { nested: true } }),
    JSON.stringify({ method: "notifications/initialized" }),
    JSON.stringify({ method: "tools/call", params: { name: "mesh_status" } }),
    JSON.stringify({ id: 3, method: "unknown" }),
    JSON.stringify({ id: 0, method: "ping" }),
    statusRequest.trim(),
  ].join("\r\n") + "\r\n";
  const replies = await runClient("../src/bridge/mcp.mjs", { input, lines: true });
  assert.equal(replies.length, 9);
  assert.ok(replies.every((reply) => reply.jsonrpc === "2.0"));
  assert.deepEqual(replies.slice(0, 7).map(({ id, error }) => [id, error.code]), [
    [null, -32700], [null, -32600], [null, -32600], [null, -32600], [null, -32600],
    ["bad-method", -32600], [3, -32601],
  ]);
  assert.deepEqual(replies[7], { jsonrpc: "2.0", id: 0, result: {} });
  assert.equal(JSON.parse(replies[8].result.content[0].text).mesh.binding, "process");
});

test("MCP rejects malformed tool arguments before dispatch", async () => {
  const params = [null, [], {}, { name: ["mesh_status"] }, ...[[], false, 0, "", "abc", ["item"]]
    .map((value) => ({ name: "mesh_status", arguments: value }))];
  const input = params.map((value, id) => JSON.stringify({
    id, method: "tools/call", params: value,
  })).join("\n") + "\n";
  const replies = await runClient("../src/bridge/mcp.mjs", { input, lines: true, statusFault: "unexpected" });
  assert.equal(replies.length, params.length);
  for (const [i, { id, result }] of replies.entries()) {
    assert.equal(id, i);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Invalid tool (parameters|arguments)/);
  }
});

test("a broken status reply or opaque bridge failure yields one readable MCP tool error", async () => {
  for (const [statusFault, expected] of [
    ["opaque", "MCP_TOOL_FAILED"], ["array", "INVALID_MCP_STATUS"], ["missing", "INVALID_RPC_RESPONSE"],
  ]) {
    const response = await runClient("../src/bridge/mcp.mjs", { input: statusRequest, statusFault });
    assert.deepEqual(response.result, { isError: true, content: [{ type: "text", text: expected }] });
  }
});

test("MCP derives scoped credentials from the verified bridge at startup", async () => {
  const response = await runClient("../src/bridge/mcp.mjs", { input: statusRequest });
  const status = JSON.parse(response.result.content[0].text);
  assert.equal(status.target, "verified");
  assert.equal(status.authority, "Bearer scoped");
  assert.equal(status.mesh.binding, "process");
  assert.deepEqual(status.params, { collab_id: "fixture", epoch: 3 });
});

test("MCP startup rejects an invalid ancestry result before running owner commands", async () => {
  const input = JSON.stringify({ id: 1, method: "tools/list" }) + "\n";
  await assert.rejects(runClient("../src/bridge/mcp.mjs", {
    input,
    environment: { FIXTURE_BINDING: "false" },
  }), (error) => /INVALID_MCP_PROCESS_BINDING/.test(error.stderr) && error.stdout === "");
});

for (const inherited of [false, true]) {
  test(`importing the fallback sender has no effect (inherited session: ${inherited})`, async () => {
    const environment = {
      FIXTURE_DENY_FETCH: "1",
      ...(inherited && { AGENTSBRIDGE_URL: "http://127.0.0.1:52001", AGENTSBRIDGE_TOKEN: "worker" }),
    };
    const reply = await runClient("../scripts/scoped-send.mjs", {
      importOnly: true, environment, args: ["dsh", "never send this"],
    });
    assert.deepEqual(reply, { imported: true });
  });
}

test("the fallback sender needs both inherited credentials and never borrows the local endpoint", async () => {
  const args = ["dsh", "message"];
  const environment = { AGENTSBRIDGE_URL: "http://127.0.0.1:52001", AGENTSBRIDGE_TOKEN: "worker" };
  for (const [key, value] of Object.entries(environment))
    await assert.rejects(runClient("../scripts/scoped-send.mjs", { args, environment: { [key]: value } }),
      /Run inside a managed AgentsBridge CLI session/);
  const reply = await runClient("../scripts/scoped-send.mjs", { args, environment });
  assert.equal(reply.authority, "Bearer worker");
  assert.deepEqual([reply.params.to, reply.params.body], args);
  assert.ok(reply.params.id);
});

test("unmanaged MCP calls stay with the bridge freshly verified for that request", async () => {
  const response = await runClient("../src/bridge/mcp.mjs", {
    input: statusRequest,
    bindProcess: false,
  });
  const status = JSON.parse(response.result.content[0].text);
  assert.equal(status.target, "verified");
  assert.equal(status.authority, "Bearer verified");
  assert.equal(status.mesh.binding, "unmanaged");
});

test("installation preflight preserves and stops the bridge it inspected", async () => {
  const status = await runClient("../scripts/prepare-install.mjs");
  assert.deepEqual(status, { bridge: "preserved and stopped", pid: 32001 });
});

test("explicit MCP status and sends use the same scoped identity and delegation depth", async () => {
  const environment = {
    AGENTSBRIDGE_URL: "http://127.0.0.1:52001",
    AGENTSBRIDGE_TOKEN: "explicit",
    AGENTSBRIDGE_AGENT: "kimi",
    AGENTSBRIDGE_COLLAB_ID: "bound",
    AGENTSBRIDGE_EPOCH: "7",
    MESH_DEPTH: "1",
  };
  async function invoke(input) {
    const response = await runClient("../src/bridge/mcp.mjs", { input, environment });
    return JSON.parse(response.result.content[0].text);
  }
  const { mesh } = await invoke(statusRequest);
  assert.deepEqual(mesh, { actor: "kimi", binding: "explicit", collab_id: "bound", epoch: 7, delegate_depth: 1 });
  const send = await invoke(JSON.stringify({
    ...JSON.parse(statusRequest),
    params: { name: "mesh_send", arguments: { to: "dsh", body: "task", collab_id: "ignored", epoch: 55 } },
  }) + "\n");
  assert.equal(send.authority, "Bearer explicit");
  assert.equal(send.params.from, mesh.actor);
  assert.equal(send.params.epoch, mesh.epoch);
  assert.equal(send.params.collab_id, mesh.collab_id);
  assert.equal(send.params.delegate_depth, mesh.delegate_depth + 1);
});

test("the MCP tool list and dispatch agree on methods, required fields and actor ownership", async () => {
  const fixtures = [
    ["mesh_create", "create", { cwd: "test", goal: "work" }, "coordinator"],
    ["mesh_send", "send", { to: "kimi", body: "work" }, "from"],
    ["mesh_budget", "planBudget", {}, "actor"],
    ["mesh_models", "modelOptions", { to: "dsh" }],
    ["mesh_check", "check", { task_id: "t1" }],
    ["mesh_wait", "wait", { task_id: "t1" }],
    ["mesh_deliver", "deliver", { task_id: "t1", path: "file" }],
    ["mesh_progress", "progress", { text: "started" }, "agent"],
    ["mesh_decision", "decision", { text: "ready" }],
    ["mesh_complete", "complete", { summary: "done" }],
    ["mesh_review", "review", { accept: true }, "reviewer"],
    ["mesh_status", "capabilities", {}],
  ];
  const frames = fixtures.map(([name, , required, identity], id) => {
    const args = { ...required };
    if (identity) args[identity] = "other";
    if (name === "mesh_send") Object.assign(args, { id: "stable", retry_of: "old", type: "retry", delegate_depth: 9 });
    return { id, method: "tools/call", params: { name, arguments: args } };
  });
  frames.unshift({ id: -1, method: "tools/list" });
  const input = frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n";
  for (const bindProcess of [false, true]) {
    const replies = await runClient("../src/bridge/mcp.mjs", {
      input, bindProcess, lines: true, traceMethods: true,
      environment: { AGENTSBRIDGE_AGENT: "codex", MESH_DEPTH: "1", FIXTURE_MCP_VERSION: "5.0.0" },
    });
    const [list, ...responses] = replies.sort((a, b) => a.id - b.id);
    const visible = fixtures.slice(bindProcess ? 1 : 0);
    assert.deepEqual(list.result.tools.map(({ name }) => name), visible.map(([name]) => name));
    for (const [i, { inputSchema }] of list.result.tools.entries()) {
      assert.equal(inputSchema.additionalProperties, false);
      assert.deepEqual(inputSchema.required, Object.keys(visible[i][2]));
    }
    assert.equal(responses.length, fixtures.length);
    for (const [id, { result }] of responses.entries()) {
      const [name, method, required, identity] = fixtures[id];
      if (bindProcess && name === "mesh_create") {
        assert.equal(result.isError, true);
        assert.equal(result.content[0].text, "Unknown tool");
        continue;
      }
      const actual = JSON.parse(result.content[0].text);
      assert.equal(actual.method, method);
      const params = { ...required };
      if (bindProcess) Object.assign(params, { collab_id: "fixture", epoch: 3 });
      if (identity) params[identity] = "codex";
      if (name === "mesh_send") Object.assign(params, { id: "stable", delegate_depth: 2 });
      assert.deepEqual(actual.params, params, name);
    }
  }
});

test("MCP declares owner review selection, warns for one release and then refuses unknown arguments before RPC", async () => {
  const calls = [
    ["mesh_create", { cwd: "folder", goal: "go", reviewer: "kimi" }],
    ["mesh_create", { cwdd: "secret-value", coordinator: "other" }],
    ["mesh_create", { execution: { kimi: { effort: "old" } } }],
    ["mesh_complete", { summary: "ok", artifacts: [{ path: "a", sha256: "x", extra: 1 }] }],
    ["mesh_status", { ["__proto__"]: {} }],
    ["mesh_status", { ["bad\nkey"]: "secret-value" }],
    ["mesh_send", { to: "codex", body: "self", other: false }],
  ];
  const input = [{ id: -1, method: "tools/list" }, ...calls.map(([name, args], id) =>
    ({ id, method: "tools/call", params: { name, arguments: args } }))]
    .map(frame => JSON.stringify(frame)).join("\n") + "\n";
  for (const version of ["5.0.9", "5.1.0", "6.0.0"]) {
    const responses = await runClient("../src/bridge/mcp.mjs", {
      input, lines: true, bindProcess: false, environment: { FIXTURE_MCP_VERSION: version, AGENTSBRIDGE_AGENT: "codex" }
    });
    const [list, ok, ...extra] = responses.sort((a, b) => a.id - b.id).map(r => r.result);
    const reviewer = list.tools.find(tool => tool.name === "mesh_create").inputSchema.properties.reviewer;
    assert.deepEqual(reviewer, { enum: ["user", ...workerKinds], default: "user" });
    assert.equal(ok.content.length, 1);
    assert.equal(JSON.parse(ok.content[0].text).params.reviewer, "kimi");
    const self = extra.pop();
    if (version === "5.0.9") {
      assert.equal(self.content[0].text, "SELF_DELEGATION");
      assert.equal(JSON.parse(extra[0].content[0].text).params.coordinator, "codex");
    } else assert.match(self.content[0].text, /UNDECLARED_ARGUMENT/);
    for (const [i, result] of extra.entries()) {
      const warn = version === "5.0.9";
      assert.equal(Boolean(result.isError), !warn);
      assert.equal(result.content.length, warn ? 2 : 1);
      const message = result.content.at(-1).text;
      assert.match(message, /UNDECLARED_ARGUMENT/);
      assert.ok(message.includes(["cwdd", "execution.kimi.effort", "artifacts[0].extra", "__proto__", "<field>"][i]));
      assert.doesNotMatch(message, /secret-value|bad\nkey/);
      if (warn) assert.match(message, /5\.1/);
    }
  }
});

test("MCP creation and dispatch expose the same ordered execution fields accepted by the domain", async () => {
  const input = JSON.stringify({ id: 1, method: "tools/list", jsonrpc: "2.0" }) + "\n";
  const { result } = await runClient("../src/bridge/mcp.mjs", { input, bindProcess: false });
  const execution = name => result.tools.find(tool => tool.name === name).inputSchema.properties.execution;
  const options = execution("mesh_send");
  const create = execution("mesh_create");
  assert.deepEqual(Object.keys(create.properties), workerKinds);
  assert.deepEqual(Object.keys(options.properties), ["model", "reasoning_effort"]);
  assert.equal(options.additionalProperties, false);
  assert.deepEqual(options.required, []);
  for (const kind of workerKinds) assert.deepEqual(create.properties[kind], options);
  for (const [key, schema] of Object.entries(options.properties)) {
    assert.deepEqual(schema, { type: "string" });
    const valid = { [key]: "原".repeat(512) };
    assert.deepEqual(normalizeExecution(valid), valid);
    for (const invalid of ["", " ", "x\ny", "a\r", "b\0", "x".repeat(513), 1])
      assert.throws(() => normalizeExecution({ [key]: invalid }), /INVALID_EXECUTION_OPTION:/);
  }
  assert.throws(() => normalizeExecution({ effort: "high" }), /INVALID_EXECUTION_OPTION: effort/);
  assert.throws(() => normalizeExecution(null), /INVALID_EXECUTION_OPTIONS/);
});

test("installation never confirms a shutdown with a missing receipt", async () => {
  await assert.rejects(runClient("../scripts/prepare-install.mjs", {
    environment: { FIXTURE_EMPTY_RECEIPT: "yes" },
  }), /INVALID_RPC_RESPONSE/);
});

test("installation keeps checking a former owner after a wall-clock adjustment", async () => {
  assert.deepEqual(await runClient("../scripts/prepare-install.mjs", {
    environment: { FIXTURE_LATE_EXIT: "yes" },
  }), { bridge: "preserved and stopped", pid: 32001 });
});

test("installation cannot report shutdown on a denied process probe", async () => {
  await assert.rejects(
    runClient("../scripts/prepare-install.mjs", { environment: { FIXTURE_PID_ERROR: "EPERM" } }),
    /INSTALL_BRIDGE_CLEANUP_PENDING/,
  );
});

test("MCP routing vocabulary matches task admission and acceptance is limited before trimming", async () => {
  const input = JSON.stringify({ id: 1, method: "tools/list", jsonrpc: "2.0" }) + "\n";
  const { result } = await runClient("../src/bridge/mcp.mjs", { input, bindProcess: false });
  const routing = result.tools.find((tool) => tool.name === "mesh_send").inputSchema.properties.routing;
  assert.deepEqual(routing.required, ["kind", "complexity"]);
  assert.equal(routing.additionalProperties, false);
  const { kind, complexity, acceptance } = routing.properties;
  assert.deepEqual(kind.enum, ["routine", "backend", "frontend", "exploration", "3d", "bulk_low_risk", "general"]);
  assert.deepEqual(complexity.enum, ["low", "medium", "high"]);
  assert.deepEqual(acceptance, { type: "string" });
  for (const name of kind.enum) {
    for (const level of complexity.enum) {
      const value = { kind: name, complexity: level };
      assert.deepEqual(normalizeRouting(value), value);
      for (const field of routing.required)
        assert.throws(() => normalizeRouting({ ...value, [field]: undefined }), /INVALID_TASK_ROUTING/);
    }
  }
  const base = { kind: "3d", complexity: "low" };
  const exact = "🙂".repeat(512);
  assert.equal(normalizeRouting({ ...base, acceptance: exact }).acceptance, exact);
  assert.equal(normalizeRouting({ ...base, acceptance: "  ok  " }).acceptance, "ok");
  for (const patch of [{ acceptance: exact + " " }, { acceptance: 1 }, { ["__proto__"]: true }, { unknown: true }])
    assert.throws(() => normalizeRouting({ ...base, ...patch }), /INVALID_TASK_ROUTING/);
});

test("the JSON object guard distinguishes records from arrays without interpreting their fields", () => {
  for (const value of [null, undefined, true, false, 0, -1, "", "{}", [], [{}], () => ({})])
    assert.equal(isJsonObject(value), false);
  for (const value of [{}, { length: 0 }, JSON.parse('{"__proto__":null}'), Object.create(null)])
    assert.equal(isJsonObject(value), true);
  const unreadable = { get field() { throw new Error("payload accessed"); } };
  assert.equal(isJsonObject(unreadable), true);
});

test("installation refuses ambiguous task state before requesting shutdown", async () => {
  for (const snapshot of [
    null, {}, { collaborations: {} }, { collaborations: [null] },
    ...[undefined, null, [], "tasks", { a: null }, { a: {} }, { a: { state: "future" } },
      { a: { state: "toString" } }].map(tasks => ({ collaborations: [{ id: "c", tasks }] })),
  ]) {
    await assert.rejects(runClient("../scripts/prepare-install.mjs", {
      environment: { FIXTURE_SNAPSHOT: JSON.stringify(snapshot), FIXTURE_REFUSE_SHUTDOWN: "yes" },
    }), /INVALID_SHUTDOWN_SNAPSHOT/);
  }
});

test("the installation and reload checks use the same task vocabulary and a bounded preserve operation", async () => {
  for (const state of ["queued", "retrying", "running"]) {
    const snapshot = { collaborations: [{ id: "active", tasks: { a: { state } } }] };
    await assert.rejects(runClient("../scripts/prepare-install.mjs", {
      environment: { FIXTURE_SNAPSHOT: JSON.stringify(snapshot), FIXTURE_REFUSE_SHUTDOWN: "yes" },
    }), /INSTALL_BLOCKED_ACTIVE_TASKS/);
  }
  const tasks = { "0": { state: "cancelled" }, other: { state: "failed" }, third: { state: "completed" } };
  const snapshot = { cursor: 12, collaborations: [
    { id: "old", tasks }, { id: "empty", tasks: {} },
    { id: 12, state: "active", created_seq: 9, updated_seq: 9 },
    { id: "closed", state: "stopped", created_seq: 10, updated_seq: 12 },
  ] };
  assert.deepEqual(await runClient("../scripts/prepare-install.mjs", {
    environment: { FIXTURE_SNAPSHOT: JSON.stringify(snapshot), FIXTURE_CHECK_PRESERVE: "yes" },
  }), { bridge: "preserved and stopped", pid: 32001 });
});

test("an installation cannot treat a negative or non-object shutdown acknowledgement as success", async () => {
  for (const result of [null, false, [], {}, { ok: "true" }, { ok: false }]) {
    await assert.rejects(runClient("../scripts/prepare-install.mjs", {
      environment: { FIXTURE_SHUTDOWN: JSON.stringify(result) },
    }), /INVALID_SHUTDOWN_RECEIPT/);
  }
});

test("importing the install preflight never probes or stops a daemon", async () => {
  assert.deepEqual(await runClient("../scripts/prepare-install.mjs", {
    importOnly: true, environment: { FIXTURE_INSTALL_PING: "unexpected" },
  }), { imported: true });
});

test("installation checks the response identity before any state or shutdown call", async () => {
  assert.deepEqual(await runClient("../scripts/prepare-install.mjs", {
    environment: { FIXTURE_PROFILE_PID: "32001", FIXTURE_INSTALL_PING: '{"ok":true,"pid":32001}' },
  }), { bridge: "preserved and stopped", pid: 32001 });
  for (const ping of [null, [], {}, { pid: -8 }, { pid: "32001" }, { ok: false, pid: 32001 }, { pid: 1234 }]) {
    await assert.rejects(runClient("../scripts/prepare-install.mjs", {
      environment: {
        FIXTURE_PROFILE_PID: "32001", FIXTURE_INSTALL_PING: JSON.stringify(ping), FIXTURE_REFUSE_SNAPSHOT: "yes",
      },
    }), /INVALID_INSTALL_BRIDGE_IDENTITY/);
  }
});

test("a missing file or refused listener cannot authorize an installation while the daemon slot is occupied", async () => {
  for (const mode of ["absent", "refused"]) {
    const environment = { FIXTURE_INSTALL_PING: mode };
    assert.deepEqual(await runClient("../scripts/prepare-install.mjs", { environment }), { bridge: "not running" });
    await assert.rejects(runClient("../scripts/prepare-install.mjs", {
      environment: { ...environment, FIXTURE_SERVICE_LOCK: "held" },
    }), /INSTALL_BRIDGE_CLEANUP_PENDING/);
  }
  await assert.rejects(runClient("../scripts/prepare-install.mjs", {
    environment: { FIXTURE_INSTALL_PING: "transport-enoent" },
  }), /transport unavailable/);
});

test("an exited PID cannot certify cleanup while a listener still owns the service slot", async () => {
  await assert.rejects(runClient("../scripts/prepare-install.mjs", {
    environment: { FIXTURE_SERVICE_LOCK: "held" },
  }), /INSTALL_BRIDGE_CLEANUP_PENDING/);
});

test("invalid installation preparation arguments cannot contact or stop a service", async () => {
  const environment = { FIXTURE_DENY_FETCH: "1" };
  for (const args of [["--help"], ["--dry-run"], ["--install"], ["extra"]]) {
    await assert.rejects(runClient("../scripts/prepare-install.mjs", { args, environment }), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /ERR_PARSE_ARGS_(UNKNOWN_OPTION|UNEXPECTED_POSITIONAL)/);
      return true;
    });
  }
});

for (const [command, invalid] of [
  ["mesh", [[""], ["  "], ["--help"], ["snapshot", "{}", "--dry-run"], ["send", "{}", "private-extra"]]],
  ["scoped-send", [[], ["--help"], ["dsh"], ["--help", "body"], ["", "body"], ["kimi", "first", "private-extra"]]],
]) {
  test(command + " refuses ambiguous arguments before making a request", async () => {
    const environment = {
      AGENTSBRIDGE_URL: "http://127.0.0.1:52001", AGENTSBRIDGE_TOKEN: "worker", FIXTURE_DENY_FETCH: "1",
    };
    for (const args of invalid) {
      await assert.rejects(runClient("../scripts/" + command + ".mjs", { args, environment }), error => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, "");
        assert.match(error.stderr, /INVALID_.*ARGUMENTS/);
        assert.doesNotMatch(error.stderr, /private-extra/);
        return true;
      });
    }
  });
}

test("positional CLI inputs preserve default snapshots, extension methods and a complete worker message", async () => {
  const mesh = args => runClient("../scripts/mesh.mjs", { args, traceMethods: true });
  assert.equal((await mesh([])).method, "snapshot");
  const reply = await mesh(["extension.status", '{"id":"item"}']);
  assert.equal(reply.method, "extension.status");
  assert.deepEqual(reply.params, { id: "item" });
  const body = "--literal  内容\n second line  ";
  const sent = await runClient("../scripts/scoped-send.mjs", {
    args: ["kimi", body],
    environment: { AGENTSBRIDGE_URL: "http://127.0.0.1:52001", AGENTSBRIDGE_TOKEN: "worker" },
  });
  assert.equal(sent.params.body, body);
});

test("probes drop inherited task credentials and cannot fall back to the owner client", async () => {
  const env = childEnvironment({
    AGENTSBRIDGE_TOKEN: "inherited", AGENTSBRIDGE_URL: "http://127.0.0.1:1",
    AGENTSBRIDGE_EPOCH: "3", AGENTSBRIDGE_AGENT: "dsh", AGENTSBRIDGE_COLLAB_ID: "private",
    MESH_DEPTH: "2", AGENTSBRIDGE_HOME: fixtureDirectory("ab-diagnostic-"),
  });
  const child = await execute(process.execPath, ["--input-type=module", "-e", `
    import { workerEnvironment } from ${JSON.stringify(new URL("../src/bridge/launch-environment.mjs", import.meta.url).href)};
    const probe = workerEnvironment({ CURSOR_CONFIG_DIR: "profile" });
    const task = workerEnvironment({ AGENTSBRIDGE_TOKEN: "assigned", AGENTSBRIDGE_URL: "task-endpoint",
      AGENTSBRIDGE_AGENT: "dsh", AGENTSBRIDGE_COLLAB_ID: "own", AGENTSBRIDGE_EPOCH: "1", MESH_DEPTH: "1" });
    console.log(JSON.stringify({ probe: Object.fromEntries(Object.entries(probe).filter(([k]) => k.startsWith("AGENTSBRIDGE_") || k === "MESH_DEPTH" || k === "CURSOR_CONFIG_DIR")), task: task.AGENTSBRIDGE_TOKEN, parent: process.env.AGENTSBRIDGE_TOKEN }));
  `], { env, windowsHide: true });
  const { probe, task, parent } = JSON.parse(child.stdout);
  assert.equal(task, "assigned");
  assert.equal(parent, "inherited");
  assert.equal(probe.CURSOR_CONFIG_DIR, "profile");
  for (const key of ["AGENTSBRIDGE_TOKEN", "AGENTSBRIDGE_URL", "AGENTSBRIDGE_EPOCH", "AGENTSBRIDGE_AGENT",
    "AGENTSBRIDGE_COLLAB_ID", "MESH_DEPTH"]) assert.equal(probe[key], undefined, key);
  assert.equal(probe.AGENTSBRIDGE_DIAGNOSTIC, "1");
  await execute(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { ensureBridge, endpoint, inheritedEndpoint } from ${JSON.stringify(new URL("../src/bridge/client.mjs", import.meta.url).href)};
    assert.throws(endpoint, /DIAGNOSTIC_BRIDGE_ACCESS_DENIED/);
    assert.throws(inheritedEndpoint, /DIAGNOSTIC_BRIDGE_ACCESS_DENIED/);
    await assert.rejects(ensureBridge(), /DIAGNOSTIC_BRIDGE_ACCESS_DENIED/);
  `], { env: childEnvironment(probe), windowsHide: true });
});

test("a task running the local command keeps its own grant instead of opening the owner endpoint", async () => {
  const environment = {
    AGENTSBRIDGE_URL: "http://127.0.0.1:52001", AGENTSBRIDGE_TOKEN: "task",
    AGENTSBRIDGE_AGENT: "kimi", AGENTSBRIDGE_COLLAB_ID: "work", AGENTSBRIDGE_EPOCH: "1",
    MESH_DEPTH: "1", AGENTSBRIDGE_PARENT_PID: "401",
  };
  const snapshot = await runClient("../scripts/mesh.mjs", { args: ["snapshot"], environment });
  assert.equal(snapshot.authority, "Bearer task");
  for (const command of ["../scripts/prepare-install.mjs", "../scripts/mesh.mjs", "../src/bridge/mcp.mjs"])
    for (const key of ["AGENTSBRIDGE_URL", "AGENTSBRIDGE_TOKEN"])
      await assert.rejects(runClient(command, {
        input: statusRequest, bindProcess: false,
        environment: { ...environment, [key]: "", FIXTURE_DENY_FETCH: "1" },
      }), error => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /MANAGED_BRIDGE_ACCESS_DENIED/);
        assert.equal(error.stdout, "");
        return true;
      });
});

test("a nested local command reads one round and cannot use owner controls on a live fixture", async t => {
  const home = fixtureDirectory("ab-command-grant-");
  const daemon = await fixtureDaemon(t, home);
  const { engine } = daemon;
  const c = engine.create({ cwd: home, goal: "mine" });
  const other = engine.create({ cwd: home, goal: "other" });
  const { url, token } = daemon.issueWorkerEndpoint(c, { to: "dsh", epoch: c.epoch, hop: 0 });
  const env = workerEnvironment({
    AGENTSBRIDGE_HOME: home, AGENTSBRIDGE_URL: url, AGENTSBRIDGE_TOKEN: token,
    AGENTSBRIDGE_AGENT: "dsh", AGENTSBRIDGE_COLLAB_ID: c.id,
    AGENTSBRIDGE_EPOCH: String(c.epoch), MESH_DEPTH: "0",
  });
  const cli = (method, params = {}) => execute(process.execPath, [
    fileURLToPath(new URL("../scripts/mesh.mjs", import.meta.url)), method, JSON.stringify(params),
  ], { env, windowsHide: true, timeout: 5000 });
  const { stdout } = await cli("snapshot");
  assert.deepEqual(JSON.parse(stdout).collaborations.map(row => row.id), [c.id]);
  await assert.rejects(cli("stop", { collab_id: other.id }), /CONTROL_REQUIRES_USER_TOKEN/);
  assert.notEqual(engine.get(other.id).state, "stopped");
  await engine.stop(c.id);
  await assert.rejects(cli("snapshot"), /HTTP 403/);
});
