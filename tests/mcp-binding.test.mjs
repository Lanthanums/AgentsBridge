import test from "node:test";
import childProcess from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { fakeCliSpec } from "./fixtures/fake-cli.mjs";
import { testFilteredMcp } from "./fixtures/mcp-env-client.mjs";
import { callEndpoint } from "../src/bridge/client.mjs";
import { AcpAdapter } from "../src/bridge/adapters/acp.mjs";

const expectedEntry = join(import.meta.dirname, "../src/bridge/mcp.mjs");

test("the filtered SDK client launches the bridge entry with only home and agent from bridge settings", async (t) => {
  const failure = new Error("fixture launch failed");
  const spawn = mockBuiltin(t, childProcess, "spawn", () => { throw failure; });
  const home = fixtureDirectory("ab-bind-launch-");
  const source = {
    FAKE_BIND_HOME: home,
    FAKE_BIND_RESULT: join(home, "binding.json"),
    AGENTSBRIDGE_TOKEN: "inherited-fixture-token",
    AGENTSBRIDGE_EPOCH: "7",
    AGENTSBRIDGE_AGENT: "codex",
  };
  await assert.rejects(testFilteredMcp(source), error => error === failure);
  assert.equal(spawn.mock.callCount(), 1);
  const [command, args, { env }] = spawn.mock.calls[0].arguments;
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [expectedEntry]);
  assert.deepEqual(Object.keys(env).filter(key => key.startsWith("AGENTSBRIDGE_")).sort(), [
    "AGENTSBRIDGE_AGENT", "AGENTSBRIDGE_HOME",
  ]);
  assert.equal(env.AGENTSBRIDGE_AGENT, "dsh");
  assert.equal(env.AGENTSBRIDGE_HOME, home);
});

test("the filtered SDK client needs isolated paths before it launches", async (t) => {
  const spawn = mockBuiltin(t, childProcess, "spawn", () => { throw new Error("unexpected launch"); });
  for (const source of [{}, { FAKE_BIND_HOME: "home" }, { FAKE_BIND_RESULT: "result" }])
    await assert.rejects(testFilteredMcp(source), /Missing binding fixture paths/);
  assert.equal(spawn.mock.callCount(), 0);
});

test("a real MCP child with SDK-filtered env is process-bound and cannot become an unmanaged owner", async (t) => {
  const home = fixtureDirectory("ab-bind-e2e-"),
    result = join(home, "binding.json");
  const d = await fixtureDaemon(t, home, {
    factory: () => {
      const a = new AcpAdapter("dsh", fakeCliSpec());
      const original = a.start.bind(a);
      a.start = (options) =>
        original({
          ...options,
          env: {
            ...options.env,
            FAKE_MODE: "mcp_bind",
            FAKE_BIND_HOME: home,
            FAKE_BIND_RESULT: result,
          },
        });
      return a;
    },
  });
  const c = d.engine.create({
    cwd: home,
    goal: "SDK env filtering scope test",
  });
  const task = d.engine.send({ collab_id: c.id, to: "dsh", body: "bind" });
  let status;
  for (let i = 0; i < 10; i++) {
    status = await d.engine.wait(task.task_id, 4000);
    if (["completed", "failed"].includes(status.state)) break;
  }
  assert.equal(status.state, "completed", status.error);
  const b = JSON.parse(readFileSync(result, "utf8"));
  assert.equal(b.mesh.binding, "process");
  assert.equal(b.mesh.collab_id, c.id);
  assert.equal(b.mesh.epoch, 1);
  assert.equal(b.create_exposed, false);
  assert.deepEqual(b.tool_names, [
    "mesh_send", "mesh_budget", "mesh_models", "mesh_check", "mesh_wait",
    "mesh_deliver", "mesh_progress", "mesh_decision", "mesh_complete",
    "mesh_review", "mesh_status",
  ]);
  assert.equal(b.public_tool_fields, true);
  assert.equal(b.routing_exposed, true);
  assert.equal(b.budget.collab_id, c.id);
  assert.equal(b.budget.budget.max_rounds, 49);
  assert.equal(b.budget.request_rounds, 1);
  assert.ok(
    d.journal.events(0, undefined, 5000).some(
      (e) =>
        e.type === "agent.progress" &&
        e.collab_id === c.id &&
        e.agent === "dsh" &&
        e.data.text === "FILTERED_ENV_BOUND",
    ),
  );
});

test("process binding selects the verified host's launch credential", {
  skip: process.platform !== "win32",
  timeout: 15000,
}, async (t) => {
  const home = fixtureDirectory("ab-bind-host-");
  const { promise: started, resolve: markStarted } = Promise.withResolvers();
  let launchToken, launch, host;
  const daemon = await fixtureDaemon(t, home, {
    factory: () => new class extends AcpAdapter {
      constructor() {
        super("dsh", fakeCliSpec());
      }
      start(options) {
        host = this;
        launchToken = options.env.AGENTSBRIDGE_TOKEN;
        launch = options;
        return super.start({ ...options, env: { ...options.env, FAKE_MODE: "freeze" } });
      }
    }(),
  });
  const { engine, descriptor, journal } = daemon;
  const collab = engine.create({ cwd: home, goal: "Bind the current native host" });
  engine.on("event", (event) => {
    if (event.type === "process.started" && event.collab_id === collab.id)
      markStarted(event.data.host_pid);
  });
  engine.send({ collab_id: collab.id, to: "dsh", body: "hold" });
  const pid = await started;
  const [server] = launch.mcpServers;
  assert.equal(server.name, "agentsbridge");
  assert.equal(server.command, process.execPath);
  assert.deepEqual(server.args, [expectedEntry]);
  const { MESH_DEPTH, ...shared } = launch.env;
  assert.equal(MESH_DEPTH, "0");
  assert.equal(shared.AGENTSBRIDGE_AGENT, "dsh");
  assert.equal(shared.AGENTSBRIDGE_COLLAB_ID, collab.id);
  assert.equal(shared.AGENTSBRIDGE_EPOCH, String(collab.epoch));
  assert.equal(shared.AGENTSBRIDGE_URL, descriptor.url);
  assert.deepEqual(server.env, Object.entries(shared).map(([name, value]) => ({ name, value })));
  const unrelated = daemon.issueWorkerEndpoint(collab, { to: "dsh", epoch: collab.epoch, hop: 3 });
  assert.ok(unrelated.token && unrelated.token !== launchToken);
  const binding = await callEndpoint(descriptor, "scopeForProcess", { pid, agent: "dsh" });
  assert.ok(binding.token === launchToken, "binding must return the credential from this host's launch");
  assert.equal(binding.collab_id, collab.id);
  assert.equal((await callEndpoint(binding, "planBudget")).collab_id, collab.id);
  assert.ok(journal.events(0, collab.id).every((event) => !JSON.stringify(event).includes(launchToken)));
  await host.destroy();
  await assert.rejects(callEndpoint(binding, "planBudget"), /HTTP 403/);
  assert.equal((await callEndpoint(unrelated, "planBudget")).collab_id, collab.id);
});
