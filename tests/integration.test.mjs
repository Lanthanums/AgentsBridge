import test from "node:test";
import { parseDocument } from "@decimalturn/toml-patch";
import { parse as parseYaml } from "yaml";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, { mkdirSync, writeFileSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { withProbeEnvironment } from "../scripts/verification-run.mjs";
import { plan } from "../integration/codex/install.mjs";
import { workerLaunchOptions } from "../src/bridge/worker-runtime.mjs";
import { configSnapshot, jsonMcpPlan, meshConfig, pinnedNode } from "../integration/shared.mjs";

async function fixturePublisher(dir, name) {
  const module = new URL("../integration/shared.mjs", import.meta.url);
  module.search = name;
  return withProbeEnvironment(async configure => {
    configure({ LOCALAPPDATA: dir });
    return import(module.href);
  });
}

test("Codex migration removes only mesh/Grix tables and preserves other settings; repeated plan converges", () => {
  const dir = fixtureDirectory("ab-toml-"),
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

test("Codex migration preserves unrelated arrays, quoted headers and multiline examples", () => {
  const file = join(fixtureDirectory("ab-codex-structure-"), "config.toml");
  const original = [
    '\uFEFFmodel="same"',
    'sample = """',
    "[mcp_servers.mesh]",
    'command = "documentation"',
    '"""',
    "huge = 9223372036854775807",
    '[mcp_servers.mesh]',
    'command = "old"',
    '[[profiles.prod.tools]]',
    'name = "keep one"',
    '[[profiles.prod.tools]]',
    'name = "keep two"',
    '[mcp_servers."grix.legacy"]',
    'command = "retire"',
    '[mcp_servers."not]mesh"]',
    'command = "keep"',
    '[projects."C:\\\\work]space"]',
    'trust_level = "trusted"',
    '',
  ].join("\r\n");
  writeFileSync(file, original);
  const { value, summary } = plan(file);
  assert.deepEqual(summary.removed_sections, ["mesh", "grix.legacy"]);
  assert.ok(value.includes('[mcp_servers.mesh]\r\ncommand = "documentation"'));
  assert.ok(value.startsWith("\uFEFF"));
  assert.doesNotMatch(value, /(?<!\r)\n/);
  assert.match(value, /huge = 9223372036854775807/);
  assert.match(value, /name = "keep one"/);
  assert.match(value, /name = "keep two"/);
  assert.match(value, /command = "keep"/);
  assert.match(value, /trust_level = "trusted"/);
  assert.doesNotMatch(value, /retire|"old"/);
  assert.equal(readFileSync(file, "utf8"), original);
  writeFileSync(file, value);
  assert.equal(plan(file).summary.changed, false);
});

test("Codex migration recognizes TOML key paths without touching similarly named fields", () => {
  const file = join(fixtureDirectory("ab-codex-keys-"), "config.toml");
  for (const text of [
    '["mcp_servers" . "m\\u0065sh"]\ncommand="old"',
    'mcp_servers."mesh".command = "old"',
    '[mcp_servers]\nmesh = { command = "old" }',
    'mcp_servers = { mesh = { command = "old" } }',
    "['mcp_servers'.'mesh'.env]\nKEY = 'old'",
  ]) {
    writeFileSync(file, 'description = "keep"\n' + text + '\n[other.mesh]\nkey = "unchanged"\n');
    const { value, summary } = plan(file);
    assert.deepEqual(summary.removed_sections, ["mesh"]);
    assert.doesNotMatch(value, /old/);
    assert.match(value, /AGENTSBRIDGE_RUNTIME_BUILD/);
    assert.ok(value.includes('[other.mesh]\nkey = "unchanged"'));
    writeFileSync(file, value);
    assert.equal(plan(file).summary.changed, false);
  }
});

test("Codex migration never copies trailing array commas to TOML 1.0 inline tables", () => {
  const file = join(fixtureDirectory("ab-codex-commas-"), "config.toml");
  const sample = 'labels = [\n  ["one"],\n  ["two"],\n]\n';
  for (const section of [
    '[mcp_servers]\nmesh.command="old"\nnot_mesh.command="keep"\n',
    '[mcp_servers."mesh.exe"]\ncommand="keep"\n',
  ]) {
    writeFileSync(file, sample + section);
    const { value } = plan(file);
    assert.ok(value.startsWith(sample));
    assert.doesNotMatch(value, /,\s*}/);
    assert.match(value, /AGENTSBRIDGE_RUNTIME_BUILD/);
  }
});

test("Codex migration rejects malformed TOML without echoing configuration data", () => {
  const file = join(fixtureDirectory("ab-codex-syntax-"), "config.toml");
  for (const text of [
    'token = "private-value\n[mcp_servers.mesh]\ncommand = "old"\n',
    '[mcp_servers.mesh]\ncommand="private-value"\n[mcp_servers.mesh]\ncommand="old"\n',
    'mcp_servers = "private-value"\n',
  ]) {
    writeFileSync(file, text);
    assert.throws(() => plan(file), (error) => {
      assert.match(error.message, /TOML/);
      assert.doesNotMatch(error.stack, /private-value/);
      return true;
    });
    assert.equal(readFileSync(file, "utf8"), text);
  }
});

test("Codex planner imports safely and the CLI uses the planned snapshot", () => {
  const dir = fixtureDirectory("ab-codex-plan-import-");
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
      const entrypoint = new URL("../../src/bridge/entrypoint.mjs", process.env.AB_FIXTURE_INSTALLER_URL);
      const { isDirectRun } = await import(entrypoint);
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
  for (const extra of ["--help", "--dry-run", "example", "--instal", "--token=private-argument"]) {
    const response = invoke(["--install", extra], {
      AB_FIXTURE_CONFLICT_FILE: config, AB_FIXTURE_EXTERNAL_TOML: 'model="read"\n',
    });
    assert.equal(response.status, 1);
    assert.equal(response.stdout, "");
    assert.doesNotMatch(response.stderr, /private-argument/);
    assert.equal(readFileSync(config, "utf8"), original);
    assert.equal(fs.existsSync(join(dir, "AgentsBridge")), false);
  }
  function checkInstalledConfig() {
    const written = readFileSync(config, "utf8");
    assert.match(written, /\[mcp_servers\.mesh\]/);
    const { mesh } = parseDocument(written).toJsObject.mcp_servers;
    assert.equal(mesh.command, process.execPath);
    assert.deepEqual(mesh.args, [fileURLToPath(new URL("../src/bridge/mcp.mjs", import.meta.url))]);
    assert.equal(mesh.env.AGENTSBRIDGE_AGENT, "codex");
  }
  const installed = run("--install");
  assert.equal(readFileSync(installed.write.backup, "utf8"), original);
  checkInstalledConfig();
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

  const malformed = 'token = "private-value\n';
  writeFileSync(config, malformed);
  const invalid = invoke(["--install"]);
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /Codex TOML/);
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /private-value/);
  assert.equal(readFileSync(config, "utf8"), malformed);
  assert.deepEqual(readdirSync(join(dir, "AgentsBridge/mesh-v2/config-backups")), backups);

  unlinkSync(config);
  const created = run("--install");
  assert.equal(created.write.backup, null);
  checkInstalledConfig();
  assert.deepEqual(readdirSync(join(dir, "AgentsBridge/mesh-v2/config-backups")), backups);
});
test("JSON harness merge preserves unrelated nested fields and removes old dependencies without writing", () => {
  const dir = fixtureDirectory("ab-json-"),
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
  const dir = fixtureDirectory("ab-json-plan-");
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

test("a JSON installer publishes only the reviewed snapshot even after callers edit the preview", async () => {
  const dir = fixtureDirectory("ab-json-edited-");
  const file = join(dir, "mcp.json");
  const original = '{"other":{"nested":1},"mcpServers":{"keep":{"args":["keep"]},"mesh":{"command":"old"}}}';
  writeFileSync(file, original);
  const installer = await fixturePublisher(dir, "json-edited-preview");
  const plan = installer.jsonMcpPlan(file, "cursor", "reviewed");
  const expected = JSON.stringify(plan.value, null, 2) + "\n";
  plan.value.other.nested = 2;
  plan.value.mcpServers.keep.args.length = 0;
  plan.value.mcpServers.mesh.command = "unreviewed";
  assert.equal(plan.summary.mesh.command, "reviewed");
  plan.summary.mesh.args.push("not part of the plan");
  const result = await plan.publish();
  assert.equal(readFileSync(result.backup, "utf8"), original);
  assert.equal(readFileSync(file, "utf8"), expected);
  assert.equal(installer.jsonMcpPlan(file, "cursor", "reviewed").changed, false);
});

test("integration file publication preserves separate exact backups in the same millisecond", async (t) => {
  const dir = fixtureDirectory("ab-config-publication-");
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
  mockBuiltin(t, fs, "fsyncSync", () => { throw interrupted; });
  const source = publisher.configSnapshot(path);
  await assert.rejects(() => source.publish("unpublished", "fixture"), interrupted);
  restoreBuiltins(t);
  assert.equal(readFileSync(path, "utf8"), "next");
  assert.deepEqual(readdirSync(publisher.backupRoot), backups);
  await publisher.configSnapshot(path).publish("recovered", "fixture");
  assert.equal(readFileSync(path, "utf8"), "recovered");
});

test("JSON installation backs up its planned bytes when the target changes during backup", async (t) => {
  const dir = fixtureDirectory("ab-config-backup-race-");
  const path = join(dir, "mcp.json");
  const original = Buffer.from('\uFEFF{"mcpServers":{}}\r\n');
  const external = '{"mcpServers":{},"fromAnotherProcess":true}\n';
  writeFileSync(path, original);
  const mkdir = fs.mkdirSync;
  const installer = await fixturePublisher(dir, "backup-race-fixture");

  const plan = installer.jsonMcpPlan(path, "cursor");
  mockBuiltin(t, fs, "mkdirSync", (target, options) => {
    if (target === installer.backupRoot) writeFileSync(path, external);
    return mkdir(target, options);
  });
  await assert.rejects(() => plan.publish(), /CONFIG_CHANGED/);
  restoreBuiltins(t);
  assert.equal(readFileSync(path, "utf8"), external);
  const backups = readdirSync(installer.backupRoot);
  assert.equal(backups.length, 1);
  assert.deepEqual(readFileSync(join(installer.backupRoot, backups[0])), original);
});

function onConfigStaged(t, target, callback) {
  const { openSync, fsyncSync } = fs;
  let candidate;
  const staged = t.mock.fn(callback);
  mockBuiltin(t, fs, "openSync", (file, ...args) => {
    const fd = openSync(file, ...args);
    if (args[0] === "wx" && file.startsWith(target + ".") && file.endsWith(".tmp")) candidate = fd;
    return fd;
  });
  mockBuiltin(t, fs, "fsyncSync", fd => {
    fsyncSync(fd);
    if (fd !== candidate) return;
    candidate = undefined;
    staged();
  });
  return staged.mock;
}

test("JSON installation rejects a config change while the planned replacement is staged", async (t) => {
  const dir = fixtureDirectory("ab-config-change-");
  const path = join(dir, "mcp.json");
  const original = '{"mcpServers":{}}\n';
  const external = '{"mcpServers":{},"fromAnotherProcess":true}\n';
  writeFileSync(path, original);
  const installer = await fixturePublisher(dir, "snapshot-conflict-fixture");
  const plan = installer.jsonMcpPlan(path, "cursor");
  const injected = onConfigStaged(t, path, () => writeFileSync(path, external));
  await assert.rejects(() => plan.publish(), /CONFIG_CHANGED/);
  assert.equal(injected.callCount(), 1);
  restoreBuiltins(t);
  assert.equal(readFileSync(path, "utf8"), external);
  const receipt = readdirSync(dir).find(name => name.endsWith(".ab-write.json"));
  const { pending, file } = JSON.parse(readFileSync(join(dir, receipt), "utf8"));
  assert.equal(file, "mcp.json");
  assert.match(pending, /^mcp\.json\..+\.tmp$/);
  const candidate = JSON.parse(readFileSync(join(dir, pending), "utf8"));
  assert.ok(candidate.mcpServers.mesh);
  assert.equal(candidate.fromAnotherProcess, undefined);
  const backups = readdirSync(installer.backupRoot);
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(installer.backupRoot, backups[0]), "utf8"), original);
});

test("a moved or altered backup cannot authorize replacement of the original configuration", async t => {
  for (const fault of ["missing", "in place", "same bytes", "directory"]) {
    const root = fixtureDirectory("ab-backup-check-");
    const target = join(root, "config");
    const original = Buffer.from("before\n");
    writeFileSync(target, original);
    const installer = await fixturePublisher(root, "backup-check-" + fault);
    const source = installer.configSnapshot(target);
    const staged = onConfigStaged(t, target, () => {
      const folder = installer.backupRoot;
      const [name] = readdirSync(folder);
      const backup = join(folder, name);
      assert.deepEqual(readFileSync(backup), original);
      if (fault === "missing") unlinkSync(backup);
      if (fault === "in place") writeFileSync(backup, "broken\n");
      if (fault === "same bytes") {
        fs.renameSync(backup, join(root, "previous.bak"));
        writeFileSync(backup, original);
      }
      if (fault === "directory") {
        fs.renameSync(folder, join(root, "previous"));
        mkdirSync(folder);
        writeFileSync(backup, original);
      }
    });
    try {
      await assert.rejects(() => source.publish("after", "fixture"), /ENOENT|candidate changed|CONFIG_CHANGED/);
    } finally {
      restoreBuiltins(t);
    }
    assert.equal(staged.callCount(), 1);
    assert.deepEqual(readFileSync(target), original);
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith("config")), ["config"]);
  }
});

test("a backup directory selected for publication cannot be replaced before staging", async t => {
  const root = fixtureDirectory("ab-backup-owner-");
  const target = join(root, "config");
  writeFileSync(target, "save");
  const installer = await fixturePublisher(root, "backup-owner");
  const folder = installer.backupRoot;
  mkdirSync(folder, { recursive: true });
  const source = installer.configSnapshot(target);
  const mkdir = fs.mkdirSync;
  mockBuiltin(t, fs, "mkdirSync", (path, options) => {
    if (path === folder) fs.renameSync(folder, join(root, "previous"));
    return mkdir(path, options);
  });
  await assert.rejects(() => source.publish("next", "fixture"), /CONFIG_CHANGED/);
  restoreBuiltins(t);
  assert.equal(readFileSync(target, "utf8"), "save");
  assert.deepEqual(readdirSync(folder), []);
});

for (const phase of ["preview", "staging", "last read"]) {
  test(`config publication rejects an identical replacement after ${phase}`, async t => {
    const home = fixtureDirectory("ab-config-file-");
    const publisher = await fixturePublisher(home, "config-file-" + phase);
    const path = join(home, "settings.json");
    const original = '{"keep":true}';
    writeFileSync(path, original);
    const plan = publisher.configSnapshot(path);
    let replacement;
    function changeFile() {
      fs.renameSync(path, join(home, "moved"));
      writeFileSync(path, original);
      replacement = fs.lstatSync(path, { bigint: true }).ino;
    }
    if (phase === "preview") changeFile();
    else {
      const method = phase === "staging" ? "fsyncSync" : "readFileSync";
      const call = fs[method];
      let count = 0;
      mockBuiltin(t, fs, method, (...args) => {
        const result = call(...args);
        if ((method === "fsyncSync" || args[0] === path) && ++count === 2) changeFile();
        return result;
      });
    }
    await assert.rejects(() => plan.publish("new", "fixture"), /CONFIG_CHANGED/);
    assert.equal(fs.lstatSync(path, { bigint: true }).ino, replacement);
    assert.equal(readFileSync(path, "utf8"), original);
    if (phase === "preview") assert.equal(fs.existsSync(publisher.backupRoot), false);
  });
}

test("a config plan keeps its original directory through replacement, even for identical or missing files", async () => {
  for (const previous of [null, "", "{}"]) {
    const root = fixtureDirectory("ab-config-folder-");
    const installer = await fixturePublisher(root, "config-folder-" + String(previous));
    const folder = join(root, "profile");
    const path = previous === null ? join(folder, "missing", "mcp.json") : join(folder, "mcp.json");
    mkdirSync(folder);
    if (previous !== null) writeFileSync(path, previous);
    const plan = installer.configSnapshot(path, { allowMissing: true });
    fs.renameSync(folder, join(root, "previous"));
    mkdirSync(folder);
    if (previous !== null) writeFileSync(path, previous);
    await assert.rejects(() => plan.publish("other", "fixture"), /CONFIG_CHANGED/);
    if (previous === null) assert.deepEqual(readdirSync(folder), []);
    else assert.equal(readFileSync(path, "utf8"), previous);
    assert.equal(fs.existsSync(installer.backupRoot), false);
  }
});

test("config publication follows a stable directory alias but rejects a new or redirected alias", async () => {
  const root = fixtureDirectory("ab-config-alias-");
  const installer = await fixturePublisher(root, "config-alias");
  const alias = join(root, "selected");
  const one = join(root, "first");
  const two = join(root, "second");
  for (const path of [one, two]) mkdirSync(path);
  const config = join(alias, "mcp.json");
  const missing = installer.configSnapshot(config, { allowMissing: true });
  fs.symlinkSync(one, alias, "junction");
  await assert.rejects(() => missing.publish("unreviewed", "fixture"), /CONFIG_CHANGED/);
  await installer.configSnapshot(config, { allowMissing: true }).publish("original", "fixture");
  assert.equal(readFileSync(join(one, "mcp.json"), "utf8"), "original");
  const plan = installer.configSnapshot(config);
  fs.unlinkSync(alias);
  fs.symlinkSync(two, alias, "junction");
  writeFileSync(config, "original");
  await assert.rejects(() => plan.publish("changed", "fixture"), /CONFIG_CHANGED/);
  assert.equal(readFileSync(config, "utf8"), "original");
  assert.equal(fs.existsSync(installer.backupRoot), false);
});

test("a configuration directory replaced during backup cannot receive the staged config", async t => {
  const root = fixtureDirectory("ab-config-backup-");
  const folder = join(root, "profile");
  const path = join(folder, "mcp.json");
  mkdirSync(folder);
  writeFileSync(path, "{}");
  const installer = await fixturePublisher(root, "config-before-stage");
  const plan = installer.jsonMcpPlan(path, "cursor");
  const mkdir = fs.mkdirSync;
  mockBuiltin(t, fs, "mkdirSync", (target, options) => {
    if (target === installer.backupRoot) {
      fs.renameSync(folder, join(root, "previous"));
      mkdir(folder);
      writeFileSync(path, "{}");
    }
    return mkdir(target, options);
  });
  await assert.rejects(() => plan.publish(), /CONFIG_CHANGED/);
  restoreBuiltins(t);
  assert.deepEqual(readdirSync(folder), ["mcp.json"]);
  assert.equal(readFileSync(path, "utf8"), "{}");
  assert.equal(readFileSync(join(root, "previous", "mcp.json"), "utf8"), "{}");
});

test("JSON planning retains filesystem errors and protects a newly created config", async () => {
  const dir = fixtureDirectory("ab-config-created-");
  assert.throws(() => jsonMcpPlan(dir, "kimi"), { code: "EISDIR" });
  const path = join(dir, "mcp.json");
  const plan = jsonMcpPlan(path, "kimi");
  const external = '{"mcpServers":{"keep":{"command":"external"}}}';
  writeFileSync(path, external);
  await assert.rejects(() => plan.publish(), /CONFIG_CHANGED/);
  assert.equal(readFileSync(path, "utf8"), external);
});

test("config snapshots preserve the distinction between an empty file and a missing file", async () => {
  const dir = fixtureDirectory("ab-config-empty-");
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
  const home = fixtureDirectory("ab-config-publisher-lock-");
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

test("loading harness installers cannot publish or run CLI parsing in a host process", () => {
  const home = fixtureDirectory("ab-install-import-");
  const entry = new URL("../integration/", import.meta.url).href;
  const result = spawnSync(process.execPath, [
    "--input-type=module", "-e", `
      for (const actor of ["kimi", "dsh", "cursor", "codex"])
        await import(new URL(actor + "/install.mjs", process.env.FIXTURE_INTEGRATION));
    `, "--", "host.mjs", "--install", "--config", join(home, "cursor.json"),
  ], {
    env: {
      ...process.env, LOCALAPPDATA: home, USERPROFILE: home, HOME: home,
      KIMI_CODE_HOME: home, DSH_HOME: home, FIXTURE_INTEGRATION: entry,
    },
    encoding: "utf8", windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout + result.stderr, "");
  assert.deepEqual(readdirSync(home), []);
});

test("explicit DSH selectors fail before discovery if their value is empty or another option", () => {
  const root = fixtureDirectory("ab-dsh-scope-");
  const entry = fileURLToPath(new URL("../integration/dsh/install.mjs", import.meta.url));
  for (const args of [
    ["--profile="], ["--profile", " , "], ["--profile", "--dry-run"],
    ["--profile=aa", "--profile="], ["--profiles-dir="], ["--profiles-dir", "   "],
    ["--profiles-dir", "-h"], ["--profiles-dir", "--install"],
  ]) {
    const result = spawnSync(process.execPath, [entry, "--install", ...args], {
      cwd: root, env: { ...process.env, DSH_HOME: root, LOCALAPPDATA: root },
      windowsHide: true, encoding: "utf8", timeout: 10000,
    });
    assert.equal(result.status, 2, args.join(" ") + " " + result.stderr);
    assert.match(result.stderr, /--profile(s-dir)? requires/);
    assert.equal(result.stdout, "");
  }
  assert.deepEqual(readdirSync(root), []);
});

function dshHarness({ parentOnly = false } = {}) {
  const dir = fixtureDirectory("ab-dsh-profile-");
  const home = join(dir, "dsh");
  const profiles = join(home, "profiles");
  const library = join(home, "node_modules/yaml");
  mkdirSync(profiles, { recursive: true });
  mkdirSync(dirname(library));
  // A package outside DSH_HOME must not satisfy runtime discovery.
  const target = parentOnly ? join(dir, "node_modules/yaml") : library;
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "index.js"),
    "module.exports = require(" + JSON.stringify(fileURLToPath(import.meta.resolve("yaml"))) + ");");
  const entry = fileURLToPath(new URL("../integration/dsh/install.mjs", import.meta.url));
  const preload = new URL("./fixtures/harness-node.mjs", import.meta.url).href;
  function invoke(...args) {
    return spawnSync(process.execPath, ["--import", preload, entry, "--profiles-dir", profiles, ...args], {
      cwd: dir, env: { ...process.env, DSH_HOME: home, LOCALAPPDATA: dir },
      windowsHide: true, encoding: "utf8", timeout: 10000,
    });
  }
  return { dir, profiles, library, invoke };
}

test("DSH rejects conflicting profile directories before selecting or changing profiles", () => {
  const { dir, invoke } = dshHarness();
  const path = join(dir, "different", "acp", "cordis.patch.yml");
  mkdirSync(dirname(path), { recursive: true });
  const before = "- insert:\n    - id: keep\n";
  writeFileSync(path, before);
  const result = invoke("--install", "--profiles-dir=different");
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /--profiles-dir/);
  assert.equal(result.stdout, "");
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(fs.existsSync(join(dir, "AgentsBridge")), false);
});

test("DSH never falls back to an unrelated ancestor's YAML installation", () => {
  const { profiles, invoke } = dshHarness({ parentOnly: true });
  const path = join(profiles, "test", "cordis.patch.yml");
  mkdirSync(dirname(path));
  writeFileSync(path, "[]\n");
  const result = invoke("--install");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /DSH bundled "yaml"/);
  assert.equal(readFileSync(path, "utf8"), "[]\n");
});

test("DSH uses the profile library first and falls back only to its own home", () => {
  const { profiles, library, invoke } = dshHarness();
  const patch = join(profiles, "test", "cordis.patch.yml");
  mkdirSync(dirname(patch));
  writeFileSync(patch, "[]\n");
  const preferred = join(profiles, "node_modules/yaml");
  mkdirSync(preferred, { recursive: true });
  const module = join(preferred, "index.js");
  const fallback = join(library, "index.js");
  writeFileSync(module, readFileSync(fallback));
  const marker = join(library, "loaded");
  writeFileSync(fallback, 'require("node:fs").writeFileSync(__dirname + "/loaded", "unexpected");');
  const result = invoke();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(marker), false);
  writeFileSync(fallback, readFileSync(module));
  writeFileSync(module, 'module.exports = {};');
  const recovered = invoke();
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(readFileSync(patch, "utf8"), "[]\n");
});

test("DSH never prints source lines from parser or alias errors", () => {
  const { dir, profiles, invoke } = dshHarness();
  const path = join(profiles, "test", "cordis.patch.yml");
  mkdirSync(dirname(path));
  for (const raw of [
    "- id: keep\n  config: { token: private-demo, unexpected: } }\n",
    "- id: keep\n  config: *private-demo\n",
    "- &private-demo\n  id: mcp-grix\n- id: keep\n  fallback: *private-demo\n",
  ]) {
    writeFileSync(path, raw);
    const result = invoke("--install");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /YAML/);
    assert.doesNotMatch(result.stdout + result.stderr, /private-demo/);
    assert.equal(readFileSync(path, "utf8"), raw);
  }
  assert.equal(fs.existsSync(join(dir, "AgentsBridge")), false);
});

test("DSH validates the emitted document before a backup or replacement", () => {
  const { dir, profiles, invoke, library } = dshHarness();
  const path = join(profiles, "test", "cordis.patch.yml");
  mkdirSync(dirname(path));
  const raw = "- id: untouched\n  token: keep\n";
  writeFileSync(path, raw);
  fs.appendFileSync(join(library, "index.js"), `
    const { parseDocument } = module.exports;
    module.exports = { ...module.exports, parseDocument(...args) {
      const doc = parseDocument(...args);
      const format = doc.toString.bind(doc);
      doc.toString = options => format(options).replace("token: keep", "token: changed");
      return doc;
    } };
  `);
  const result = invoke("--install");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /YAML/);
  assert.equal(readFileSync(path, "utf8"), raw);
  assert.equal(fs.existsSync(join(dir, "AgentsBridge")), false);
});

test("DSH preserves sibling patch operations and exact integers when removing a legacy row", () => {
  const { profiles, invoke } = dshHarness();
  const path = join(profiles, "test", "cordis.patch.yml");
  mkdirSync(dirname(path));
  const raw = [
    "- insert:",
    "    - id: mcp-grix",
    "  replace: [keep-also]",
    "- insert:",
    "    - id: keep",
    "      value: 9223372036854775807",
    "",
  ].join("\n");
  writeFileSync(path, raw);
  const result = invoke("--install");
  assert.equal(result.status, 0, result.stderr);
  const next = readFileSync(path, "utf8");
  assert.match(next, /9223372036854775807/);
  assert.match(next, /keep-also/);
  assert.doesNotMatch(next, /mcp-grix/);
  assert.equal(next.match(/id: mcp-mesh/g)?.length, 1);
  const repeated = invoke("--install");
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.match(repeated.stdout, /updated 0 profile/);
  assert.equal(readFileSync(path, "utf8"), next);
});

test("DSH replaces mesh rows without losing unrelated entries or leading comments", () => {
  const { dir, profiles, invoke } = dshHarness();
  const old = new Map();
  for (const [name, rows] of [
    ["flat", ["# profile header", "- id: mcp-mesh", "  name: old-mcp", "- insert:"]],
    ["nested", ["- insert:", "    - id: other", "    # profile header", "    - id: mcp-mesh"]],
  ]) {
    const path = join(profiles, name, "cordis.patch.yml");
    mkdirSync(join(profiles, name), { recursive: true });
    const text = "\uFEFF" + [
      ...rows, "    - id: mcp-grix", "    - id: mcp-mesh", "    - id: grix-note",
      "      name: keep", "    - id: keep-mcp", "      config: { serverName: other }", "",
    ].join("\r\n");
    old.set(path, text);
    writeFileSync(path, text);
  }
  function install(...args) {
    const result = invoke(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  assert.match(install(), /2 profile\(s\) would change/);
  for (const [path, text] of old) assert.equal(readFileSync(path, "utf8"), text);
  assert.match(install("--install", "--profiles-dir=" + relative(dir, profiles), "--profile=flat"), /updated 1 profile/);
  const nested = join(profiles, "nested", "cordis.patch.yml");
  assert.equal(readFileSync(nested, "utf8"), old.get(nested));
  assert.match(install("--install", "--profile", "flat, nested", "--profile=flat"), /updated 1 profile/);
  assert.match(install("--install"), /updated 0 profile/);
  for (const path of old.keys()) {
    const text = readFileSync(path, "utf8");
    assert.ok(text.startsWith("\uFEFF"));
    assert.doesNotMatch(text, /(?<!\r)\n|mcp-grix/);
    assert.match(text, /# profile header/);
    assert.match(text, /grix-note/);
    assert.match(text, /serverName: other/);
    assert.equal(text.match(/id: mcp-mesh/g)?.length, 1);
    const rows = parseYaml(text.slice(1)).flatMap(row => row.insert ?? [row]);
    const { config } = rows.find(row => row.id === "mcp-mesh");
    assert.equal(config.command, pinnedNode);
    assert.deepEqual(config.args, [fileURLToPath(new URL("../src/bridge/mcp.mjs", import.meta.url))]);
    assert.equal(config.env.AGENTSBRIDGE_AGENT, "dsh");
  }
  const backups = join(dir, "AgentsBridge/mesh-v2/config-backups");
  assert.deepEqual(readdirSync(backups).map(file => readFileSync(join(backups, file), "utf8")).sort(),
    [...old.values()].sort());
});

test("configuration snapshots reject invalid UTF-8 before planning and retain literal replacement characters", async () => {
  const dir = fixtureDirectory("ab-invalid-encoding-");
  const installer = await fixturePublisher(dir, "encoding");
  const path = join(dir, "profile");
  const bytes = (text) => Buffer.concat([Buffer.from('{"key":"'), text, Buffer.from('"}')]);
  const valid = bytes(Buffer.from("�"));
  writeFileSync(path, valid);
  const plan = installer.jsonMcpPlan(path, "kimi");
  assert.equal(plan.value.key, "�");

  for (const invalid of [Buffer.of(0xFF), Buffer.of(0xC3), Buffer.of(0xED, 0xA0, 0x80)]) {
    const original = bytes(invalid);
    writeFileSync(path, original);
    assert.throws(() => installer.configSnapshot(path), /UTF-8/);
    assert.throws(() => installer.jsonMcpPlan(path, "cursor"), /UTF-8/);
    await assert.rejects(() => plan.publish(), /CONFIG_CHANGED/);
    assert.deepEqual(readFileSync(path), original);
    assert.equal(fs.existsSync(installer.backupRoot), false);
  }
});

test("harness guides preview the installers from the selected checkout", () => {
  const root = new URL("../", import.meta.url);
  const guide = readFileSync(new URL("README.md", root), "utf8");
  const commands = [...guide.matchAll(/^node integration\/([^/\s]+)\/install\.mjs\r?$/gm)];
  const integrations = new URL("integration/", root);
  const owners = readdirSync(integrations).filter(name => fs.existsSync(new URL(name + "/install.mjs", integrations)));
  assert.deepEqual(commands.map(([, name]) => name).sort(), owners.sort());
  const guides = [new URL("README.md", root), ...owners.map(name => new URL(name + "/README.md", integrations))];
  for (const path of guides) {
    const text = readFileSync(path, "utf8").replace(/\\+/g, "/");
    // The pinned Node executable may be absolute. Example server and
    // installer paths must not select someone else's checkout or profile.
    assert.doesNotMatch(text, /\b[a-z]:\/(?:Users\/|[^\r\n`]*?\/(?:integration\/[^/]+\/(?:install|smoke)|src\/bridge\/mcp)\.mjs)/i, path.pathname);
  }
});

test("installers and managed workers select the same MCP file without sharing grant state", () => {
  const expected = fileURLToPath(new URL("../src/bridge/mcp.mjs", import.meta.url));
  for (const actor of ["dsh", "cursor", "kimi", "codex"]) {
    const command = actor === "codex" ? process.execPath : pinnedNode;
    const configured = meshConfig(actor, command);
    const [managed] = workerLaunchOptions(
      { id: "c", cwd: "other workspace", participants: {} },
      { to: actor, epoch: 1, delegate_depth: 2 },
      () => ({ url: "fixture", token: "scoped" }),
    ).mcpServers;
    assert.deepEqual(configured, { command, args: [expected], env: { AGENTSBRIDGE_AGENT: actor } });
    assert.deepEqual(managed.args, configured.args);
    assert.equal(managed.command, process.execPath);
    assert.ok(managed.env.some(v => v.name === "AGENTSBRIDGE_TOKEN" && v.value === "scoped"));
    configured.args.length = 0;
    assert.deepEqual(managed.args, [expected]);
  }
});
