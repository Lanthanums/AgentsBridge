import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { userConfigPath } from "../integration/cursor/install.mjs";
import { installJsonMcp, pinnedNode } from "../integration/shared.mjs";
import { childEnvironment } from "../src/bridge/launch-environment.mjs";
import { stageMeshInstaller } from "./fixtures/mesh-installer.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";

function harness(actor) {
  const root = fixtureDirectory("ab-json-installer-");
  const entry = `integration/${actor}/install.mjs`;
  stageMeshInstaller(root, entry);
  const script = join(root, "src/bridge/mcp.mjs");
  writeFileSync(script, 'throw new Error("The installer must never start the bridge");');
  const project = join(root, ".cursor/mcp.json");
  mkdirSync(dirname(project), { recursive: true });
  writeFileSync(project, '{"mcpServers":{"mesh":{"secret":"private-project"},"old-grix":{}}}');
  const home = join(root, "user");
  const path = join(home, actor === "cursor" ? ".cursor" : ".kimi-code", "mcp.json");
  const backups = join(root, "AgentsBridge/mesh-v2/config-backups");
  const preload = new URL("./fixtures/harness-node.mjs", import.meta.url).href;
  function invoke(args, env) {
    return spawnSync(process.execPath, ["--import", preload, entry, ...args], {
      cwd: root, encoding: "utf8", windowsHide: true, timeout: 10000,
      env: childEnvironment({
        AB_FIXTURE_CONFIG_HOME: home, HOME: home, USERPROFILE: home, LOCALAPPDATA: root,
        CURSOR_CONFIG_DIR: join(root, "private-fallback"), KIMI_CODE_HOME: undefined, ...env,
      }),
    });
  }
  function run(args, env) {
    const result = invoke(args, env);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /private-/);
    return JSON.parse(result.stdout);
  }
  return { root, script, project, path, backups, invoke, run };
}

for (const actor of ["cursor", "kimi"]) {
  test(`${actor} preserves its CLI report, takes one exact backup and converges`, () => {
    const { script, project, path, backups, run, invoke } = harness(actor);
    const original = '\uFEFF{"mcpServers":{"keep":{"key":"private-token"},"legacy":{"command":"grix"},"mesh":{}}}\r\n';
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, original);
    const preview = run([]);
    assert.equal(preview.mode, "dry-run");
    assert.equal(preview.result, "would_install");
    assert.equal(preview.config_path, path);
    assert.equal(preview.would_backup, true);
    assert.equal(preview.backup, null);
    assert.deepEqual(preview.mesh, { command: pinnedNode, args: [script], env: { AGENTSBRIDGE_AGENT: actor } });
    assert.deepEqual(preview.preserved_servers, ["keep"]);
    assert.deepEqual(preview.removed_servers, ["legacy"]);
    if (actor === "cursor") {
      assert.equal(preview.config_exists, true);
      assert.equal(preview.cursor_config_dir, "set");
      assert.deepEqual(preview.project_mcp, {
        path: project, exists: true, precedence: "project_overrides_user_for_same_server_name",
        server_names: ["mesh", "old-grix"], has_mesh: true, grix_server_names: ["old-grix"],
      });
    } else {
      assert.equal(preview.owning_config_source, "default_user_home");
      assert.ok(!Object.hasOwn(preview, "config_exists"));
    }
    assert.equal(existsSync(backups), false);
    assert.equal(readFileSync(path, "utf8"), original);
    const installed = run(["--install"]);
    assert.deepEqual(installed, { ...preview, mode: "install", result: "installed", backup: installed.backup });
    assert.equal(readFileSync(installed.backup, "utf8"), original);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).mcpServers, { keep: { key: "private-token" }, mesh: preview.mesh });
    const repeated = run(["--install"]);
    assert.equal(repeated.result, "unchanged");
    assert.equal(repeated.backup, null);
    assert.equal(repeated.would_backup, false);
    writeFileSync(path, '{"key":"private-invalid"');
    const invalid = invoke(["--install"]);
    assert.equal(invalid.status, 1);
    assert.ok(invalid.stderr.includes(actor.toUpperCase() + "_MCP_INSTALL_FAILED"));
    assert.doesNotMatch(invalid.stdout + invalid.stderr, /private-/);
    assert.equal(readdirSync(backups).length, 1);
    assert.equal(readFileSync(path, "utf8"), '{"key":"private-invalid"');
  });
}

test("Cursor keeps its default user config path and accepts a supplied home", () => {
  assert.equal(userConfigPath(), join(homedir(), ".cursor", "mcp.json"));
  assert.equal(userConfigPath("workspace"), join("workspace", ".cursor", "mcp.json"));
});

test("the Cursor installation report dates scripts independently of launch directory order and overrides", () => {
  const { root, run } = harness("cursor");
  const versions = join(root, "cursor-agent", "versions");
  const env = { MESH_CURSOR_EXE: join(root, "override.exe") };
  writeFileSync(env.MESH_CURSOR_EXE, "");
  const report = () => run([], env).cli_version;
  assert.equal(report(), null);
  function install(name, directoryTime, scriptTime) {
    const directory = join(versions, name);
    mkdirSync(directory, { recursive: true });
    if (scriptTime) {
      const file = join(directory, "index.js");
      writeFileSync(file, "");
      utimesSync(file, scriptTime, scriptTime);
    } else {
      writeFileSync(join(directory, "node.exe"), "");
    }
    utimesSync(directory, directoryTime, directoryTime);
  }
  install("node-only", 1_003_000_000);
  assert.equal(report(), null);
  install("newest-directory", 1_002_000_000, 1_000_000_000);
  assert.equal(report(), "newest-directory");
  install("newest-script", 1_000_000_000, 1_002_000_000);
  assert.equal(report(), "newest-script");
  install("same-age", 1_001_000_000, 1_002_000_000);
  assert.equal(report(), readdirSync(versions).find(name => ["newest-script", "same-age"].includes(name)));
});

test("each installer selects its own override location without writing a default profile", () => {
  const cursor = harness("cursor");
  const file = join(cursor.root, "override=example.json");
  const preview = cursor.run(["--config", file]);
  assert.equal(preview.config_exists, false);
  writeFileSync(cursor.project, "{");
  const report = cursor.run(["--install", "--config", "./override=example.json", "--config=" + file]);
  assert.equal(report.project_mcp.json, "invalid");
  writeFileSync(cursor.project, Buffer.concat([Buffer.from('{"key":"'), Buffer.of(0xFF), Buffer.from('"}')]));
  assert.equal(cursor.run(["--config", file]).project_mcp.json, "invalid");
  assert.equal(report.config_path, file);
  assert.equal(report.config_exists, true);
  assert.equal(report.backup, null);
  assert.equal(existsSync(cursor.path), false);
  const kimi = harness("kimi");
  const directory = join(kimi.root, "config");
  const installed = kimi.run(["--install"], { KIMI_CODE_HOME: directory });
  assert.equal(installed.owning_config_source, "KIMI_CODE_HOME");
  assert.equal(installed.config_path, join(directory, "mcp.json"));
  assert.equal(installed.backup, null);
  assert.equal(existsSync(kimi.path), false);
});

test("the JSON installer requires an explicit boolean before reading a destination", async () => {
  const path = join(fixtureDirectory("ab-json-mode-"), "config.json");
  await assert.rejects(() => installJsonMcp(path, "kimi", "false"), /boolean installation mode/);
  assert.equal(existsSync(path), false);
});

test("an empty Cursor path or a following flag is never an installation destination", () => {
  const { root, path, invoke } = harness("cursor");
  for (const args of [["--config", "--install"], ["--config", "-h"], ["--config="], ["--config", "   "]]) {
    const result = invoke(["--install", ...args]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Missing path after --config/);
  }
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(join(root, "--install")), false);
});

test("a second Cursor target cannot redirect a write", () => {
  const { root, path, backups, invoke } = harness("cursor");
  const first = join(root, "first.json");
  const other = join(root, "other.json");
  writeFileSync(other, "{}");
  const result = invoke(["--install", "--config", first, "--config=" + other]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /--config/);
  assert.equal(existsSync(first), false);
  assert.equal(existsSync(path), false);
  assert.equal(readFileSync(other, "utf8"), "{}");
  assert.equal(existsSync(backups), false);
});

test("Kimi rejects ambiguous writes without echoing unrelated values", () => {
  const { path, backups, invoke } = harness("kimi");
  for (const arg of ["--dry-run", "--token=private-argument", "--help", "extra"]) {
    const result = invoke([arg, "--install"]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /private-argument/);
  }
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(backups), false);
});
