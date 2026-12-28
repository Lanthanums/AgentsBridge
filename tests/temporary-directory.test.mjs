import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createTemporaryDirectory } from "../scripts/temporary-directory.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";

test("scratch removal refuses another directory at the original path", (t) => {
  const outer = createTemporaryDirectory("ab-temp-");
  t.after(outer.remove);
  const scratch = createTemporaryDirectory("nested-", { parent: outer.path });
  const moved = join(outer.path, "moved");
  renameSync(scratch.path, moved);
  mkdirSync(scratch.path);
  const marker = join(scratch.path, "preserve");
  writeFileSync(marker, "other owner");
  assert.throws(scratch.remove, /INVALID_TEMPORARY_DIRECTORY/);
  assert.equal(readFileSync(marker, "utf8"), "other owner");
  assert.equal(existsSync(moved), true);
});

test("a completed cleanup cannot remove a later occupant or escape its parent", (t) => {
  const outer = createTemporaryDirectory("ab-temp-");
  t.after(outer.remove);
  const parent = outer.path;
  for (const prefix of ["", ".", "..", "../unsafe-", join(parent, "nested")])
    assert.throws(() => createTemporaryDirectory(prefix, { parent }), /INVALID_TEMPORARY_DIRECTORY/);
  const scratch = createTemporaryDirectory("nested-", { parent });
  writeFileSync(join(scratch.path, "content"), "temporary");
  scratch.remove();
  assert.equal(existsSync(scratch.path), false);
  mkdirSync(scratch.path);
  scratch.remove();
  assert.equal(existsSync(scratch.path), true);
});

test("test directories survive teardown and are released even when an assertion fails", () => {
  const root = fixtureDirectory("ab-fixture-scope-");
  const script = join(root, "failure.mjs");
  const helper = new URL("./fixtures/directory.mjs", import.meta.url).href;
  writeFileSync(script, `
    import { test } from "node:test";
    import { readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { fixtureDirectory } from ${JSON.stringify(helper)};
    const shared = fixtureDirectory("shared-", import.meta.dirname);
    test("intentional failure", (t) => {
      const privateDir = fixtureDirectory("case-", import.meta.dirname);
      writeFileSync(join(privateDir, "open"), "released");
      t.after(() => {
        writeFileSync(join(shared, "closed"), readFileSync(join(privateDir, "open")));
        writeFileSync(join(import.meta.dirname, "after"), readFileSync(join(shared, "closed")));
      });
      throw new Error("intentional failure");
    });
  `);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [script], { env, encoding: "utf8", windowsHide: true, timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout + result.stderr, /intentional failure/);
  assert.equal(readFileSync(join(root, "after"), "utf8"), "released");
  assert.deepEqual(readdirSync(root).sort(), ["after", "failure.mjs"]);
});

test("temporary inputs are fresh direct children bound to their workspace and contents", (t) => {
  const scratch = createTemporaryDirectory("ab-stage-");
  t.after(scratch.remove);
  for (const name of ["", " ", ".", "..", "../escape", "sub/file", "sub\\file", "file:other"])
    assert.throws(() => scratch.stageInput(name, "bad"), /INVALID_TEMPORARY_DIRECTORY/);
  assert.deepEqual(readdirSync(scratch.path), []);
  const first = scratch.stageInput("original", "first");
  assert.equal(first.path, join(scratch.path, "original"));
  first.verify();
  assert.throws(() => scratch.stageInput("original", "later"), /already exists/);
  assert.equal(readFileSync(first.path, "utf8"), "first");
  assert.deepEqual(readdirSync(scratch.path), ["original"]);
  writeFileSync(first.path, "stale");
  assert.throws(first.verify, /Publication candidate changed/);
});
