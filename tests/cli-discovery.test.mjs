import assert from "node:assert/strict";
import fs, { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { fixtureEnvironment } from "./fixtures/environment.mjs";
import { availableWorkers } from "../src/bridge/adapters/index.mjs";
import { workerKinds } from "../src/bridge/agents.mjs";
import { dataHome } from "../src/bridge/paths.mjs";
import { cliCapabilitiesPath, cliFingerprint, verifiedCapabilities } from "../src/bridge/probed.mjs";

const installationKeys = [
  "MESH_CODEX_EXE", "MESH_DSH_BIN", "MESH_KIMI_MAIN", "MESH_CURSOR_EXE",
  "MESH_CLAUDE_EXE", "MESH_ANTIGRAVITY_EXE",
];

async function fixture(t) {
  const root = fixtureDirectory("ab-cli-discovery-");
  fixtureEnvironment(t, {
    LOCALAPPDATA: root,
    APPDATA: root,
    PATH: undefined,
    ...Object.fromEntries(installationKeys.map(key => [key, undefined])),
  });
  const moduleUrl = new URL("../src/bridge/discover.mjs", import.meta.url);
  moduleUrl.searchParams.set("fixture", root);
  const { discover, cliKinds } = await import(moduleUrl.href);
  return { root, discover, cliKinds };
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
  const scans = mockBuiltin(t, fs, "readdirSync", (...args) => readdir(...args));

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
  fixtureEnvironment(t, { MESH_CURSOR_EXE: override });
  const readdir = fs.readdirSync;
  mockBuiltin(t, fs, "readdirSync", (dir, ...args) => {
    if (dir === versions) throw new Error("default install tree was queried");
    return readdir(dir, ...args);
  });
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
  });
  process.chdir(root);
  const workspace = join(root, "project");
  mkdirSync(workspace);
  mkdirSync(join(root, "assets"));
  const entry = join(workspace, "supplier.mjs");
  writeFileSync(join(root, "supplier.mjs"), "daemon entry");
  writeFileSync(entry, "workspace entry");
  fixtureEnvironment(t, { MESH_DSH_BIN: "./supplier.mjs", MESH_CODEX_EXE: "./codec.exe" });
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
  const physical = join(root, "physical", "project");
  const linked = join(root, "alias", "project");
  mkdirSync(physical, { recursive: true });
  mkdirSync(join(root, "alias"));
  symlinkSync(physical, linked, process.platform === "win32" ? "junction" : "dir");
  const entry = join(root, "physical", "supplier.mjs");
  writeFileSync(entry, "");
  fixtureEnvironment(t, { MESH_DSH_BIN: "../supplier.mjs" });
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
  mockBuiltin(t, fs, "statSync", (path, ...args) => {
    if (path === gone && !removed) {
      removed = true;
      fs.unlinkSync(join(gone, "codex.exe"));
      fs.rmdirSync(gone);
    }
    return stat(path, ...args);
  });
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
  mockBuiltin(t, fs, "existsSync", (path) =>
    path === versions ? reachable : exists(path),
  );
  mockBuiltin(t, fs, "readdirSync", (dir, ...args) => {
    if (dir === versions) throw denied;
    return readdir(dir, ...args);
  });

  assert.equal(discover().codex.available, false);
  reachable = true;
  assert.throws(discover, (error) => error === denied);
});

test("a probe-only CLI cannot become a mesh worker through the evidence file", async (t) => {
  const { root, discover } = await fixture(t);
  const path = join(root, "mock.exe");
  writeFileSync(path, "fixture");
  fixtureEnvironment(t, Object.fromEntries(installationKeys.map(key => [key, path])));
  const specs = discover({ cwd: root });
  assert.equal(specs.claude.available, true);
  const agents = Object.fromEntries(Object.entries(specs).map(([kind, spec]) =>
    [kind, { verified: true, fingerprint: cliFingerprint(spec) }]));
  const read = fs.readFileSync;
  mockBuiltin(t, fs, "readFileSync", (file, ...args) =>
    file === cliCapabilitiesPath(dataHome) ? JSON.stringify({ agents }) : read(file, ...args));
  assert.deepEqual(availableWorkers({ cwd: root }), workerKinds);
  agents.cursor.verified = false;
  assert.deepEqual(availableWorkers({ cwd: root }), workerKinds.filter((kind) => kind !== "cursor"));
});

test("probe names follow the immutable discovery order without extending the mesh", async (t) => {
  const { discover, cliKinds } = await fixture(t);
  assert.deepEqual(cliKinds, ["codex", "dsh", "kimi", "cursor", "claude", "antigravity"]);
  assert.ok(Object.isFrozen(cliKinds));
  assert.deepEqual(Object.keys(discover()), cliKinds);
  assert.deepEqual(cliKinds.filter((kind) => kind !== "claude"), workerKinds);
});
