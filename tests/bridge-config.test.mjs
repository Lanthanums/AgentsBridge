import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { controlledCollaboration } from "./fixtures/controlled-collaboration.mjs";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { createAdapter } from "../src/bridge/adapters/index.mjs";
import { hardTimeouts } from "../src/bridge/agents.mjs";
import { loadConfig, schedulerDefaults } from "../src/bridge/config.mjs";
import {
  defaultInstalledDesktopExecutable,
  desktopExecutable,
  developmentDesktopExecutable,
  loadRuntime,
  serializeRuntimeDescriptor,
} from "../src/bridge/runtime-descriptor.mjs";

test("the guide's config.json loads as the complete scheduler and worker defaults", () => {
  const guide = readFileSync(new URL("../docs/architecture.md", import.meta.url), "utf8");
  const sample = guide.match(/^```json\r?\n([^`]*"hardMs"[^`]*)\r?\n```/m)?.[1];
  assert.ok(sample);
  const defaults = { ...schedulerDefaults, hardMs: hardTimeouts };
  assert.deepEqual(JSON.parse(sample), defaults);
  const home = fixtureDirectory("ab-config-");
  writeFileSync(join(home, "config.json"), sample);
  assert.deepEqual(loadConfig(home), defaults);
});

test("scheduler and worker settings accept exact boundaries and reject unsupported overrides", () => {
  const home = fixtureDirectory("ab-config-");
  function read(config) {
    writeFileSync(join(home, "config.json"), JSON.stringify(config));
    return loadConfig(home);
  }
  for (const [key, min, max] of [
    ["maxConcurrent", 1, 16], ["queueLimit", 1, 1024],
    ["queueTimeoutMs", 1000, 3600000], ["quietMs", 100, 3600000],
  ]) {
    for (const value of [min, max]) assert.deepEqual(read({ [key]: value }), { [key]: value });
    for (const value of [min - 1, max + 1, min + 0.5, String(min)])
      assert.throws(() => read({ [key]: value }), { message: "Invalid config: " + key });
  }
  assert.deepEqual(read({ quietMs: null, futureLimit: 10 }), {});
  for (const value of [1000, 86400000]) {
    const result = read({ hardMs: { kimi: value, gemini: "legacy" } });
    assert.deepEqual(result.hardMs, { ...hardTimeouts, kimi: value });
    assert.notEqual(result.hardMs, hardTimeouts);
  }
  for (const key of ["user", "__proto__", "constructor", "reviewer", "toString"])
    assert.throws(() => read({ hardMs: { [key]: 1000 } }), { message: "Invalid hardMs." + key });
  for (const value of [null, "1000", 999, 1000.5, 86400001])
    assert.throws(() => read({ hardMs: { kimi: value } }), { message: "Invalid hardMs.kimi" });
});

test("partial file settings inherit scheduling and worker defaults through daemon startup", async (t) => {
  const home = fixtureDirectory("ab-config-");
  assert.deepEqual(loadConfig(home), {});
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      maxConcurrent: 2,
      quietMs: null,
      hardMs: { dsh: 1500, gemini: 50 },
    }),
  );
  const daemon = await fixtureDaemon(t, home);
  assert.equal(daemon.engine.dispatchSnapshot().limits.maxConcurrent, 2);
  assert.equal(daemon.engine.dispatchSnapshot().limits.queueLimit, schedulerDefaults.queueLimit);
  assert.equal(daemon.engine.quietMs, schedulerDefaults.quietMs);
  assert.equal(daemon.engine.hardMs.dsh, 1500);
  assert.equal(daemon.engine.hardMs.cursor, 600000);
  assert.equal(Object.hasOwn(daemon.engine.hardMs, "gemini"), false);
  writeFileSync(join(home, "config.json"), '{"queueLimit":0}');
  assert.throws(() => loadConfig(home), /Invalid config: queueLimit/);
});

test("runtime descriptors retain configured executables and tolerate absent or invalid fields", () => {
  const root = fixtureDirectory("ab-config-");
  const shared = join(root, "shared-electron");
  assert.deepEqual(loadRuntime(root), {});
  assert.equal(
    desktopExecutable(root, ""),
    join(root, "node_modules/electron/dist/electron.exe"),
  );
  assert.equal(desktopExecutable(root, shared), join(shared, "electron.exe"));
  mkdirSync(join(root, "dist"));
  const path = join(root, "dist/runtime.json");
  for (const invalid of ["null", "incomplete", '{"node":"","electron":7}']) {
    writeFileSync(path, invalid);
    assert.deepEqual(loadRuntime(root), {});
    assert.equal(desktopExecutable(root, shared), join(shared, "electron.exe"));
  }
  const manifest = { node: "node.exe", electron: "electron.exe" };
  writeFileSync(path, JSON.stringify(manifest));
  assert.deepEqual(loadRuntime(root), manifest);
  assert.equal(desktopExecutable(root, shared), manifest.electron);
  assert.equal(developmentDesktopExecutable(root, shared), join(shared, "electron.exe"));
  writeFileSync(path, serializeRuntimeDescriptor({ ...manifest, electron: "", ignored: true }));
  assert.deepEqual(loadRuntime(root), { node: manifest.node });
  assert.equal(desktopExecutable(root, shared), join(shared, "electron.exe"));
});

test("worker deadlines keep their startup values when callers reuse the options", async (t) => {
  const hardMs = { kimi: 300000 };
  const { c, engine, adapters, journal } = controlledCollaboration(t, { hardMs });
  const { task_id } = engine.send({ collab_id: c.id, to: "kimi", body: "stay within initial limit" });
  await tick();
  hardMs.kimi = 1;
  engine.monitor(Date.now() + 5000);
  assert.equal(engine.hardMs.kimi, 300000);
  assert.equal(Reflect.set(engine.hardMs, "kimi", 10), false);
  assert.equal(journal.events(0, c.id).some((event) => event.type === "agent.hard_limit"), false);
  adapters[0].finish();
  assert.equal((await engine.wait(task_id)).state, "completed");
});

test("a running engine keeps the startup limits and its own window launcher", async (t) => {
  const launched = [];
  const { engine, c, adapters, journal } = controlledCollaboration(t, {
    hardMs: { dsh: 600000 }, quietMs: 300000, ui: c => launched.push(c.id),
  });
  for (const [name, replacement] of [["quietMs", 1], ["hardMs", { dsh: 1 }]]) {
    assert.ok(Object.keys(engine).includes(name));
    assert.equal(Reflect.set(engine, name, replacement), false);
    assert.equal(Reflect.deleteProperty(engine, name), false);
  }
  assert.equal("ui" in engine, false);
  engine.ui = () => launched.push("unrelated");
  const { task_id } = engine.send({ collab_id: c.id, to: "dsh", body: "monitor startup limits" });
  await tick();
  engine.monitor(Date.now() + 5000);
  const events = journal.events(0, c.id);
  assert.equal(events.some(e => e.type === "agent.hard_limit" || e.data?.inferred), false);
  assert.deepEqual(launched, [c.id, c.id]);
  adapters[0].finish();
  assert.equal((await engine.wait(task_id)).state, "completed");
});

test("a legacy reviewer may use an injected factory, without being a native CLI", async (t) => {
  assert.throws(() => createAdapter("reviewer", { specs: {} }), /CLI_NOT_INSTALLED: reviewer/);
  const { engine, c, adapters } = controlledCollaboration(t);
  const { task_id } = engine.send({ collab_id: c.id, to: "reviewer", body: "legacy" });
  await tick();
  adapters[0].finish();
  assert.equal((await engine.wait(task_id)).state, "completed");
});

test("the default installed executable needs a known local application directory", () => {
  const home = fixtureDirectory("ab-target-location-");
  assert.equal(defaultInstalledDesktopExecutable(home), join(home, "Programs/AgentsBridge/AgentsBridge.exe"));
  for (const location of [undefined, "", "  ", "relative"])
    assert.throws(() => defaultInstalledDesktopExecutable(location), /LOCALAPPDATA is required/);
});
