import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, cpSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setImmediate as tick } from "node:timers/promises";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { Controlled, fixtureEngine } from "./fixtures/controlled-collaboration.mjs";
import { callEndpoint } from "../src/bridge/client.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { containsPath } from "../src/bridge/path-containment.mjs";
import { hasDesktopEntry, readAppManifest, sourceVersion } from "../src/bridge/version.mjs";

test("source and packaged bridge fingerprints match and react to release metadata changes", async () => {
  const root = fixtureDirectory("ab-version-");
  const staged = join(root, "staged");
  // A test launched outside this checkout must still copy this bridge.
  const previous = process.cwd();
  try {
    process.chdir(root);
    cpSync(join(projectRoot, "src/bridge"), join(root, "src/bridge"), { recursive: true });
  } finally {
    process.chdir(previous);
  }
  mkdirSync(join(root, "native"), { recursive: true });
  mkdirSync(join(root, "dist/native"), { recursive: true });
  writeFileSync(
    join(root, "native/process-tree.mjs"),
    "export const test = 1;",
  );
  // Separate compilations can emit different binaries for the same source and recipe.
  function publishJobHost(binarySha256) {
    writeFileSync(join(root, "dist/native/current.json"), JSON.stringify({
      file: `jobhost-${binarySha256}.exe`,
      sha256: "a".repeat(12),
      buildSha256: "b".repeat(64),
      binarySha256,
    }));
  }
  publishJobHost("1".repeat(64));
  const manifest = join(root, "package.json");
  writeFileSync(manifest, '{"version":"2.0.0"}');
  for (const path of ["src/bridge", "native", "dist/native", "package.json"])
    cpSync(join(root, path), join(staged, path), { recursive: true });
  const a = await import(pathToFileURL(join(root, "src/bridge/version.mjs")));
  const b = await import(pathToFileURL(join(staged, "src/bridge/version.mjs")));
  const original = a.sourceVersion();
  assert.equal(original, b.sourceVersion());
  writeFileSync(join(root, "dist/native/window-input.json"), '{"test":1}');
  assert.equal(a.sourceVersion(), original);
  assert.equal(b.sourceVersion(), original);
  publishJobHost("2".repeat(64));
  const native = a.sourceVersion();
  assert.notEqual(native, original);
  assert.equal(b.sourceVersion(), original);
  cpSync(join(root, "dist/native/current.json"), join(staged, "dist/native/current.json"));
  assert.equal(native, b.sourceVersion());
  writeFileSync(manifest, '{"version":"2.0.1"}');
  assert.notEqual(a.sourceVersion(), native);
  assert.equal(b.sourceVersion(), native);
  cpSync(manifest, join(staged, "package.json"));
  assert.equal(a.sourceVersion(), b.sourceVersion());
  for (const invalid of ["{}", '{"version":7}', '{"version":"   "}']) {
    writeFileSync(manifest, invalid);
    assert.throws(() => a.sourceVersion(), TypeError);
  }
});

test("idle reload preserves collaboration epoch and resume identity; admission freezes atomically", async (t) => {
  const home = fixtureDirectory("ab-reload-");
  const initial = new Controlled();
  const { engine, reopen } = fixtureEngine(t, { home, factory: () => initial });
  const c = engine.create({
    cwd: home,
    goal: "Preserve live collaboration across code reload",
  });
  const task = engine.send({ collab_id: c.id, to: "dsh", body: "one" });
  assert.throws(() => engine.prepareShutdown(true), /BRIDGE_HAS_ACTIVE_TASKS/);
  assert.equal(engine.closed, false);
  await tick();
  assert.equal(initial.resumeSession, null);
  initial.finish();
  assert.equal((await engine.wait(task.task_id)).state, "completed");
  const before = c.participants.dsh.session_id;
  assert.equal(before, initial.sessionId);
  engine.prepareShutdown(true);
  assert.throws(
    () => engine.send({ collab_id: c.id, to: "dsh", body: "race" }),
    /BRIDGE_RELOADING/,
  );

  const resumed = new Controlled();
  const { engine: restored, journal: restoredLog } = await reopen({ factory: () => resumed });
  const actual = restored.get(c.id);
  assert.equal(actual.state, "active");
  assert.equal(actual.epoch, c.epoch);
  assert.equal(actual.participants.dsh.session_id, before);
  const next = restored.send({ collab_id: c.id, to: "dsh", body: "two" });
  await tick();
  assert.equal(resumed.resumeSession, before);
  resumed.finish();
  assert.equal((await restored.wait(next.task_id)).state, "completed");
  assert.equal(actual.participants.dsh.session_id, before);
  assert.ok(
    !restoredLog.events(0, undefined, 5000).some((e) => e.type === "collaboration.stopped"),
  );
});

test("desktop entry uses real paths and the published manifest stays minimal", () => {
  const root = fixtureDirectory("ab-entry-");
  const main = "..local/entry.mjs";
  const manifest = { name: "test", version: "1.0.0", private: true, type: "module", main, imports: {} };
  const file = join(root, "package.json");
  writeFileSync(file, JSON.stringify({ ...manifest, devDependencies: { electron: "fixture" } }));
  assert.deepEqual(readAppManifest(file), manifest);
  assert.deepEqual(readAppManifest(pathToFileURL(file)), manifest);
  assert.equal(containsPath(root, root), true);
  assert.equal(containsPath(root, join(root, main)), true);
  assert.equal(containsPath(root, join(root, "../other")), false);
  assert.equal(hasDesktopEntry(root), false);
  mkdirSync(join(root, "..local"));
  writeFileSync(join(root, main), "");
  assert.equal(hasDesktopEntry(root), true);
  const outside = fixtureDirectory("ab-entry-outside-");
  writeFileSync(join(outside, "entry.mjs"), "");
  symlinkSync(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  for (const invalid of ["", 1, root, "..", "../entry.mjs", "..local", "linked/entry.mjs"])
    assert.equal(hasDesktopEntry(root, { main: invalid }), false);
});

test("daemon ping pins the version used to fingerprint its bridge even if the manifest changes", async (t) => {
  const home = fixtureDirectory("ab-version-ping-");
  const realRead = fs.readFileSync;
  const manifest = new URL("../package.json", import.meta.url);
  const expectedVersion = readAppManifest().version;
  const expectedBuild = sourceVersion();
  let reads = 0;
  mockBuiltin(t, fs, "readFileSync", (path, ...args) => {
    if (path?.href === manifest.href && ++reads > 1) return '{"version":"99.9.9"}';
    return realRead(path, ...args);
  });
  const daemon = await fixtureDaemon(t, home);
  const ping = await callEndpoint(daemon.descriptor, "ping", {});
  assert.equal(ping.build_id, expectedBuild);
  assert.equal(ping.version, expectedVersion);
  assert.equal(reads, 1);
});
