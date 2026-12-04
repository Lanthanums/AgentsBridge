import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig, schedulerDefaults } from "../src/bridge/config.mjs";
import {
  desktopExecutable,
  developmentDesktopExecutable,
  loadRuntime,
  serializeRuntimeDescriptor,
} from "../src/bridge/runtime-descriptor.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";

test("partial file settings inherit scheduling and worker defaults through daemon startup", async () => {
  const home = mkdtempSync(join(tmpdir(), "ab-config-"));
  assert.deepEqual(loadConfig(home), {});
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      maxConcurrent: 2,
      quietMs: null,
      hardMs: { dsh: 1500, gemini: 50 },
    }),
  );
  const daemon = await startDaemon({
    home,
    engineOptions: { ui: async () => {} },
  });
  try {
    assert.equal(daemon.engine.dispatchSnapshot().limits.maxConcurrent, 2);
    assert.equal(daemon.engine.dispatchSnapshot().limits.queueLimit, schedulerDefaults.queueLimit);
    assert.equal(daemon.engine.quietMs, schedulerDefaults.quietMs);
    assert.equal(daemon.engine.hardMs.dsh, 1500);
    assert.equal(daemon.engine.hardMs.cursor, 600000);
    assert.equal(Object.hasOwn(daemon.engine.hardMs, "gemini"), false);
  } finally {
    await daemon.close();
  }
  writeFileSync(join(home, "config.json"), '{"queueLimit":0}');
  assert.throws(() => loadConfig(home), /Invalid config: queueLimit/);
});

test("runtime descriptors retain configured executables and tolerate absent or invalid fields", () => {
  const root = mkdtempSync(join(tmpdir(), "ab-runtime-"));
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
