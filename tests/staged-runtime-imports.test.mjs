import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { verifyStagedRuntimeImports } from "../scripts/staged-runtime-imports.mjs";

const checker = fileURLToPath(new URL("../scripts/check-architecture.mjs", import.meta.url));

test("the architecture and build checks inspect imports at staged runtime paths", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ab-staged-imports-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const directory of ["native", "tests", "integration"])
    mkdirSync(join(root, directory));
  function write(path, content) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  function check() {
    const result = spawnSync(process.execPath, [checker], { cwd: root, encoding: "utf8", timeout: 10000 });
    assert.ifError(result.error);
    return result;
  }
  write("package.json", JSON.stringify({ type: "module", imports: { "#bridge/*": "./src/bridge/*" } }));
  write("native/process-tree.mjs", "export {};");
  write("src/bridge/runtime.mjs", 'import "../../native/process-tree.mjs";');
  write("src/desktop/window.mjs", "export {};");
  write("src/desktop/preload.mjs", "export {};");
  write("src/desktop/main.mjs", 'import "electron"; import "./window.mjs"; import "#bridge/runtime.mjs";');
  write("scripts/mesh.mjs", 'import "node:fs"; import "../src/bridge/runtime.mjs";');
  write("scripts/scoped-send.mjs", 'import "../src/bridge/runtime.mjs";');
  write("src/bridge/task-activity.mjs", "export {};");
  write("src/bridge/engine.mjs", 'import "./task-activity.mjs";');
  write("tests/engine.test.mjs", 'import "../src/bridge/task-activity.mjs";');
  const valid = check();
  assert.equal(valid.status, 0, valid.stderr);
  await verifyStagedRuntimeImports(root);

  write("src/bridge/runtime.mjs", 'import "../desktop/window.mjs";');
  write("src/desktop/main.mjs", 'import "../ui/helpers.mjs"; import "./preload.mjs";');
  write("src/ui/helpers.mjs", "export {};");
  write("scripts/mesh.mjs", 'import "./dev-only.mjs";');
  write("scripts/dev-only.mjs", "export {};");
  write("scripts/scoped-send.mjs", 'import "react";');
  write("src/desktop/preload.mjs", 'import "../../scripts/scoped-send.mjs";');
  write("src/bridge/consumer.mjs", 'import "./task-activity.mjs"; import "../../scripts/mesh.mjs";');
  const invalid = check();
  assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
  assert.match(invalid.stderr, /Private engine runtime: src\/bridge\/consumer.mjs -> src\/bridge\/task-activity.mjs/);
  const violations = [
    ["src/desktop/preload.mjs", "../../scripts/scoped-send.mjs"],
    ["src/bridge/consumer.mjs", "../../scripts/mesh.mjs"],
    ["src/bridge/runtime.mjs", "../desktop/window.mjs"],
    ["src/desktop/main.mjs", "../ui/helpers.mjs"],
    ["src/desktop/main.mjs", "./preload.mjs"],
    ["scripts/mesh.mjs", "./dev-only.mjs"],
    ["scripts/scoped-send.mjs", "react"],
  ].map(([file, specifier]) => `Staged runtime import: ${file} -> ${specifier}`);
  for (const message of violations) assert.ok(invalid.stderr.includes(message), invalid.stderr);
  await assert.rejects(verifyStagedRuntimeImports(root), (error) => {
    for (const message of violations) assert.ok(error.message.includes(message), error.message);
    return true;
  });
});
