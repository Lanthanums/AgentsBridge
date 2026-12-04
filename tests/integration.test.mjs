import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, { mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { plan } from "../integration/codex/install.mjs";
import { configSnapshot, jsonMcpPlan } from "../integration/shared.mjs";

async function fixturePublisher(dir, name) {
  const localAppData = process.env.LOCALAPPDATA;
  const module = new URL("../integration/shared.mjs", import.meta.url);
  module.search = name;
  try {
    process.env.LOCALAPPDATA = dir;
    return await import(module.href);
  } finally {
    if (localAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = localAppData;
  }
}
test("Codex migration removes only mesh/Grix tables and preserves other settings; repeated plan converges", () => {
  const dir = mkdtempSync(join(tmpdir(), "ab-toml-")),
    file = join(dir, "config.toml");
  writeFileSync(
    file,
    'model="same"\n[mcp_servers.other]\ncommand="keep"\n[mcp_servers.mesh]\ncommand="old"\n[mcp_servers.mesh.env]\nOLD="remove"\n[mcp_servers.grix-old]\nurl="remove"\n[mcp_servers.grix-old.env]\nSECRET="remove"\n[features]\nkeep=true\n',
  );
  const p = plan(file);
  assert.match(p.value, /model="same"/);
  assert.match(p.value, /command="keep"/);
  assert.match(p.value, /keep=true/);
  assert.doesNotMatch(p.value, /OLD=|SECRET=|grix-old/);
  writeFileSync(file, p.value);
  assert.equal(plan(file).summary.changed, false);
});

test("Codex planner imports safely and the CLI uses the planned snapshot", () => {
  const dir = mkdtempSync(join(tmpdir(), "ab-codex-plan-import-"));
  mkdirSync(join(dir, ".codex"));
  const config = join(dir, ".codex", "config.toml");
  const original = 'model="keep"\n';
  writeFileSync(config, original);
  const moduleUrl = new URL("../integration/codex/install.mjs", import.meta.url);
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `
      import os from "node:os";
      import { syncBuiltinESMExports } from "node:module";
      os.homedir = () => process.env.AB_FIXTURE_CONFIG_HOME;
      syncBuiltinESMExports();
      const { plan } = await import(process.env.AB_FIXTURE_INSTALLER_URL);
      if (typeof plan !== "function") throw new Error("Missing Codex planner");
      const shared = new URL("../shared.mjs", process.env.AB_FIXTURE_INSTALLER_URL);
      const { isDirectRun } = await import(shared);
      if (isDirectRun({ url: process.env.AB_FIXTURE_INSTALLER_URL }))
        throw new Error("The legacy guard treated an eval argument as its entry");
    `, "--", fileURLToPath(moduleUrl), "--install"],
    {
      env: { ...process.env, LOCALAPPDATA: dir, AB_FIXTURE_CONFIG_HOME: dir,
        AB_FIXTURE_INSTALLER_URL: moduleUrl.href },
      encoding: "utf8",
      windowsHide: true,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(config, "utf8"), original);
  assert.equal(result.stdout, "");

  const preload = join(dir, "profile.cjs");
  writeFileSync(preload, `
    require("node:os").homedir = () => process.env.AB_FIXTURE_CONFIG_HOME;
    if (process.env.AB_FIXTURE_CONFLICT_FILE) {
      const fs = require("node:fs");
      const read = fs.readFileSync;
      fs.readFileSync = (path, ...args) => {
        const bytes = read(path, ...args);
        if (path === process.env.AB_FIXTURE_CONFLICT_FILE)
          fs.writeFileSync(path, process.env.AB_FIXTURE_EXTERNAL_TOML);
        return bytes;
      };
    }
    require("node:module").syncBuiltinESMExports();
  `);
  const invoke = (args, env = {}) => spawnSync(
    process.execPath,
    ["--require", preload, fileURLToPath(moduleUrl), ...args],
    {
      env: { ...process.env, LOCALAPPDATA: dir, AB_FIXTURE_CONFIG_HOME: dir, ...env },
      encoding: "utf8",
      windowsHide: true,
    },
  );
  const run = (...args) => {
    const child = invoke(args);
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  assert.equal(run().changed, true);
  assert.equal(readFileSync(config, "utf8"), original);
  const installed = run("--install");
  assert.equal(readFileSync(installed.write.backup, "utf8"), original);
  assert.match(readFileSync(config, "utf8"), /\[mcp_servers\.mesh\]/);
  assert.equal(run("--install").changed, false);

  const external = 'model="external"\r\n';
  writeFileSync(config, original);
  const backups = readdirSync(join(dir, "AgentsBridge/mesh-v2/config-backups"));
  const conflicted = invoke(["--install"], {
    AB_FIXTURE_CONFLICT_FILE: config,
    AB_FIXTURE_EXTERNAL_TOML: external,
  });
  assert.equal(conflicted.status, 1, conflicted.stderr);
  assert.match(conflicted.stderr, /CONFIG_CHANGED/);
  assert.equal(readFileSync(config, "utf8"), external);
  assert.deepEqual(readdirSync(join(dir, "AgentsBridge/mesh-v2/config-backups")), backups);

  unlinkSync(config);
  const created = run("--install");
  assert.equal(created.write.backup, null);
  assert.match(readFileSync(config, "utf8"), /\[mcp_servers\.mesh\]/);
  assert.deepEqual(readdirSync(join(dir, "AgentsBridge/mesh-v2/config-backups")), backups);
});
test("JSON harness merge preserves unrelated nested fields and removes old dependencies without writing", () => {
  const dir = mkdtempSync(join(tmpdir(), "ab-json-")),
    file = join(dir, "mcp.json");
  const original = {
    setting: { keep: 1 },
    mcpServers: {
      other: { env: { KEEP: "unchanged" } },
      grix: { command: "old" },
      mesh: { args: ["old"] },
    },
  };
  writeFileSync(file, JSON.stringify(original));
  const p = jsonMcpPlan(file, "kimi");
  assert.equal(p.value.setting.keep, 1);
  assert.deepEqual(p.value.mcpServers.other, original.mcpServers.other);
  assert.ok(!p.value.mcpServers.grix);
  assert.equal(p.value.mcpServers.mesh.env.AGENTSBRIDGE_AGENT, "kimi");
  assert.equal(readFileSync(file, "utf8"), JSON.stringify(original));
});

test("JSON harness planning validates one snapshot and converges with the selected command", () => {
  const dir = mkdtempSync(join(tmpdir(), "ab-json-plan-"));
  const file = join(dir, "mcp.json");
  const command = "fixture-node";
  const fresh = jsonMcpPlan(file, "cursor", command);
  assert.equal(fresh.existed, false);
  assert.equal(fresh.changed, true);
  assert.deepEqual(fresh.summary.mesh, fresh.value.mcpServers.mesh);
  assert.equal(fresh.summary.mesh.command, command);

  writeFileSync(file, "\uFEFF" + JSON.stringify(fresh.value));
  const saved = jsonMcpPlan(file, "cursor", command);
  assert.equal(saved.existed, true);
  assert.equal(saved.changed, false);

  for (const value of ["{ invalid", '{"mcpServers":[]}', '{"mcpServers":null}', "null"]) {
    writeFileSync(file, value);
    assert.throws(() => jsonMcpPlan(file, "cursor", command), /no changes made/);
    assert.equal(readFileSync(file, "utf8"), value);
  }
});

test("integration file publication preserves separate exact backups in the same millisecond", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ab-config-publication-"));
  const path = join(dir, "config.toml");
  const previous = Buffer.from("\uFEFF# 保留\r\n");
  const updated = 'model="current"\n';
  writeFileSync(path, previous);
  const publisher = await fixturePublisher(dir, "publication-fixture");
  t.mock.method(Date, "now", () => 1770000000000);
  const first = await publisher.configSnapshot(path).publish(updated, "fixture");
  const second = await publisher.configSnapshot(path).publish("next", "fixture");
  assert.equal(first.path, path);
  assert.notEqual(first.backup, second.backup);
  assert.deepEqual(readFileSync(first.backup), previous);
  assert.deepEqual(readFileSync(second.backup), Buffer.from(updated));
  assert.equal(readFileSync(path, "utf8"), "next");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(first.backup).mode & 0o077, 0);
  }

  const backups = readdirSync(publisher.backupRoot);
  const interrupted = new Error("backup flush failed");
  const injected = t.mock.method(fs, "fsyncSync", () => { throw interrupted; });
  syncBuiltinESMExports();
  try {
    const source = publisher.configSnapshot(path);
    await assert.rejects(() => source.publish("unpublished", "fixture"), interrupted);
  } finally {
    injected.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(path, "utf8"), "next");
  assert.deepEqual(readdirSync(publisher.backupRoot), backups);
  await publisher.configSnapshot(path).publish("recovered", "fixture");
  assert.equal(readFileSync(path, "utf8"), "recovered");
});

test("JSON installation backs up its planned bytes when the target changes during backup", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ab-config-backup-race-"));
  const path = join(dir, "mcp.json");
  const original = Buffer.from('\uFEFF{"mcpServers":{}}\r\n');
  const external = '{"mcpServers":{},"fromAnotherProcess":true}\n';
  writeFileSync(path, original);
  const mkdir = fs.mkdirSync;
  const installer = await fixturePublisher(dir, "backup-race-fixture");

  const plan = installer.jsonMcpPlan(path, "cursor");
  const injected = t.mock.method(fs, "mkdirSync", (target, options) => {
    if (target === installer.backupRoot) writeFileSync(path, external);
    return mkdir(target, options);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => plan.publish(), /CONFIG_CHANGED/);
  } finally {
    injected.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(path, "utf8"), external);
  const backups = readdirSync(installer.backupRoot);
  assert.equal(backups.length, 1);
  assert.deepEqual(readFileSync(join(installer.backupRoot, backups[0])), original);
});

test("JSON installation rejects a config change while the planned replacement is staged", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ab-config-change-"));
  const path = join(dir, "mcp.json");
  const original = '{"mcpServers":{}}\n';
  const external = '{"mcpServers":{},"fromAnotherProcess":true}\n';
  writeFileSync(path, original);
  const installer = await fixturePublisher(dir, "snapshot-conflict-fixture");
  const plan = installer.jsonMcpPlan(path, "cursor");
  const fsync = fs.fsyncSync;
  let flushCount = 0;
  const injected = t.mock.method(fs, "fsyncSync", (fd) => {
    fsync(fd);
    flushCount += 1;
    if (flushCount === 2) writeFileSync(path, external);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => plan.publish(), /CONFIG_CHANGED/);
    assert.equal(injected.mock.callCount(), 2);
  } finally {
    injected.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(path, "utf8"), external);
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith("mcp.json")), ["mcp.json"]);
  const backups = readdirSync(installer.backupRoot);
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(installer.backupRoot, backups[0]), "utf8"), original);
});

test("JSON planning retains filesystem errors and protects a newly created config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ab-config-created-"));
  assert.throws(() => jsonMcpPlan(dir, "kimi"), { code: "EISDIR" });
  const path = join(dir, "mcp.json");
  const plan = jsonMcpPlan(path, "kimi");
  const external = '{"mcpServers":{"keep":{"command":"external"}}}';
  writeFileSync(path, external);
  await assert.rejects(() => plan.publish(), /CONFIG_CHANGED/);
  assert.equal(readFileSync(path, "utf8"), external);
});

test("config snapshots preserve the distinction between an empty file and a missing file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ab-config-empty-"));
  const path = join(dir, "config");
  assert.throws(() => configSnapshot(path), { code: "ENOENT" });
  writeFileSync(path, "");
  const empty = configSnapshot(path);
  assert.equal(empty.existed, true);
  assert.equal(empty.text, "");
  unlinkSync(path);
  await assert.rejects(() => empty.publish("stale replacement", "fixture"), /CONFIG_CHANGED/);
  assert.throws(() => readFileSync(path), { code: "ENOENT" });
});

test("a competing config publisher is rejected and process exit releases the lock", {
  skip: process.platform !== "win32",
}, async () => {
  const home = mkdtempSync(join(tmpdir(), "ab-config-publisher-lock-"));
  const targetDir = join(home, "target");
  const alias = join(home, "alias");
  const config = join(targetDir, "cordis.patch.yml");
  const other = join(targetDir, "other.json");
  const ready = join(home, "ready");
  mkdirSync(targetDir);
  fs.symlinkSync(targetDir, alias, "junction");
  writeFileSync(config, "original");
  const publisher = await fixturePublisher(home, "lock-fixture");
  const entry = new URL("../integration/shared.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", [
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'const [entry, config, ready] = process.argv.slice(1);',
    'const rename = fs.renameSync;',
    'fs.renameSync = (from, to) => {',
    '  if (to === config) {',
    '    fs.writeFileSync(ready, "ready");',
    '    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);',
    '    throw new Error("fixture was not terminated at the intended stage");',
    '  }',
    '  return rename(from, to);',
    '};',
    'syncBuiltinESMExports();',
    'const { configSnapshot } = await import(entry);',
    'await configSnapshot(config).publish("holder", "holder");',
  ].join("\n"), "--", entry, config, ready], {
    env: { ...process.env, LOCALAPPDATA: home },
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  try {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(ready) && child.exitCode === null && Date.now() < deadline)
      await delay(20);
    assert.equal(fs.existsSync(ready), true, stderr);

    const competing = publisher.configSnapshot(join(alias, "CORDIS.PATCH.YML"));
    await assert.rejects(() => competing.publish("replacement", "fixture"), { code: "CONFIG_BUSY" });
    const shortName = join(alias, "CORDIS~1.YML");
    if (fs.existsSync(shortName)) {
      await assert.rejects(
        () => publisher.configSnapshot(shortName).publish("short alias", "fixture"),
        { code: "CONFIG_BUSY" },
      );
    }
    assert.equal(readFileSync(config, "utf8"), "original");
    assert.equal(readdirSync(publisher.backupRoot).length, 1);
    const unrelated = await publisher.configSnapshot(other, { allowMissing: true }).publish("other", "fixture");
    assert.equal(unrelated.backup, null);
    assert.equal(readFileSync(other, "utf8"), "other");

    assert.equal(child.kill(), true);
    await exited;
    const retried = await competing.publish("replacement", "fixture");
    assert.equal(readFileSync(retried.backup, "utf8"), "original");
    assert.equal(readFileSync(config, "utf8"), "replacement");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});
