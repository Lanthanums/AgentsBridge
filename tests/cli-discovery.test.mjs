import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cliFingerprint, verifiedCapabilities } from "../src/bridge/probed.mjs";

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "ab-cli-discovery-"));
  const keys = [
    "LOCALAPPDATA",
    "APPDATA",
    "PATH",
    "MESH_CODEX_EXE",
    "MESH_CURSOR_EXE",
    "MESH_DSH_BIN",
    "MESH_KIMI_MAIN",
    "MESH_CLAUDE_EXE",
    "MESH_ANTIGRAVITY_EXE",
  ];
  const env = keys.map((key) => [key, process.env[key]]);
  for (const key of keys) delete process.env[key];
  process.env.LOCALAPPDATA = root;
  process.env.APPDATA = root;
  t.after(() => {
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const moduleUrl = new URL("../src/bridge/discover.mjs", import.meta.url);
  moduleUrl.searchParams.set("fixture", root);
  const { discover } = await import(moduleUrl.href);
  return { root, discover };
}

function version(versions, name, files, date) {
  const path = join(versions, name);
  mkdirSync(path, { recursive: true });
  for (const file of files) writeFileSync(join(path, file), "");
  utimesSync(path, date, date);
  return path;
}

test("Cursor prefers the newest script install and couples it to its own Node", async (t) => {
  const { root, discover } = await fixture(t);
  const versions = join(root, "cursor-agent", "versions");
  const script = version(versions, "script", ["index.js"], 1_001_000_000);
  const newerNode = version(versions, "node", ["node.exe"], 1_002_000_000);
  const older = version(
    versions,
    "older-script",
    ["index.js", "node.exe"],
    1_000_000_000,
  );
  const readdir = fs.readdirSync;
  const scans = t.mock.method(fs, "readdirSync", (...args) => readdir(...args));
  syncBuiltinESMExports();

  const { cursor } = discover();
  assert.equal(cursor.command, join(script, "node.exe"));
  assert.deepEqual(cursor.args, [join(script, "index.js")]);
  assert.equal(cursor.available, false);
  assert.equal(
    scans.mock.calls.filter(({ arguments: [dir] }) => dir === versions).length,
    1,
  );

  fs.unlinkSync(join(script, "index.js"));
  fs.unlinkSync(join(older, "index.js"));
  utimesSync(older, 1_000_000_000, 1_000_000_000);
  const fallback = discover().cursor;
  assert.equal(fallback.command, join(newerNode, "node.exe"));
  assert.deepEqual(fallback.args, []);
  assert.equal(fallback.available, true);
});

test("explicit Cursor path bypasses probing the default install tree", async (t) => {
  const { root, discover } = await fixture(t);
  const versions = join(root, "cursor-agent", "versions");
  version(versions, "script", ["index.js"], 1_001_000_000);
  const override = join(root, "override.exe");
  writeFileSync(override, "");
  process.env.MESH_CURSOR_EXE = override;
  const readdir = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (dir, ...args) => {
    if (dir === versions) throw new Error("default install tree was queried");
    return readdir(dir, ...args);
  });
  syncBuiltinESMExports();
  const { cursor } = discover();
  assert.equal(cursor.command, override);
  assert.deepEqual(cursor.args, []);
  assert.equal(cursor.available, true);
});

test("relative CLI overrides use the same workspace file for launch and capability evidence", async (t) => {
  const { root, discover } = await fixture(t);
  const previous = process.cwd();
  t.after(() => {
    process.chdir(previous);
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.chdir(root);
  const workspace = join(root, "project");
  mkdirSync(workspace);
  mkdirSync(join(root, "assets"));
  const entry = join(workspace, "supplier.mjs");
  writeFileSync(join(root, "supplier.mjs"), "daemon entry");
  writeFileSync(entry, "workspace entry");
  process.env.MESH_DSH_BIN = "./supplier.mjs";
  process.env.MESH_CODEX_EXE = "./codec.exe";
  const executable = join(workspace, "codec.exe");
  writeFileSync(executable, "");
  const stale = { verified: true, fingerprint: cliFingerprint({ args: [join(root, "supplier.mjs")] }) };
  const evidence = join(root, "assets", "cli-capabilities.json");
  writeFileSync(evidence, JSON.stringify({ agents: { dsh: stale } }));

  const { dsh, codex } = discover({ cwd: workspace });
  assert.equal(verifiedCapabilities(root, "dsh", dsh), null);
  assert.deepEqual(dsh.args, [entry]);
  assert.equal(codex.command, executable);
  assert.equal(codex.available, true);
  const valid = { verified: true, fingerprint: cliFingerprint({ args: [entry] }) };
  writeFileSync(evidence, JSON.stringify({ agents: { dsh: valid } }));
  assert.deepEqual(verifiedCapabilities(root, "dsh", dsh), valid);
  assert.deepEqual(discover().dsh.args, [join(root, "supplier.mjs")]);
});

test("relative overrides use a linked workspace's registered directory", async (t) => {
  const { root, discover } = await fixture(t);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const physical = join(root, "physical", "project");
  const linked = join(root, "alias", "project");
  mkdirSync(physical, { recursive: true });
  mkdirSync(join(root, "alias"));
  symlinkSync(physical, linked, process.platform === "win32" ? "junction" : "dir");
  const entry = join(root, "physical", "supplier.mjs");
  writeFileSync(entry, "");
  process.env.MESH_DSH_BIN = "../supplier.mjs";
  assert.deepEqual(discover({ cwd: linked }).dsh.args, [entry]);
  assert.equal(discover({ cwd: linked }).dsh.available, true);
});

test("a disappearing Codex version leaves the next installed candidate usable", async (t) => {
  const { root, discover } = await fixture(t);
  const versions = join(root, "OpenAI", "Codex", "bin");
  const gone = version(versions, "one", ["codex.exe"], 1_001_000_000);
  const remains = version(versions, "two", ["codex.exe"], 1_000_000_000);
  const stat = fs.statSync;
  let removed = false;
  t.mock.method(fs, "statSync", (path, ...args) => {
    if (path === gone && !removed) {
      removed = true;
      fs.unlinkSync(join(gone, "codex.exe"));
      fs.rmdirSync(gone);
    }
    return stat(path, ...args);
  });
  syncBuiltinESMExports();
  const { codex } = discover();
  assert.equal(codex.command, join(remains, "codex.exe"));
  assert.equal(codex.available, true);
});

test("inaccessible default trees stay optional while directory reads keep errors", async (t) => {
  const { root, discover } = await fixture(t);
  const versions = join(root, "OpenAI", "Codex", "bin");
  version(versions, "one", ["codex.exe"], 1_001_000_000);
  const denied = Object.assign(new Error("mock access denied"), {
    code: "EACCES",
  });
  const exists = fs.existsSync;
  const readdir = fs.readdirSync;
  let reachable = false;
  t.mock.method(fs, "existsSync", (path) =>
    path === versions ? reachable : exists(path),
  );
  t.mock.method(fs, "readdirSync", (dir, ...args) => {
    if (dir === versions) throw denied;
    return readdir(dir, ...args);
  });
  syncBuiltinESMExports();

  assert.equal(discover().codex.available, false);
  reachable = true;
  assert.throws(discover, (error) => error === denied);
});
