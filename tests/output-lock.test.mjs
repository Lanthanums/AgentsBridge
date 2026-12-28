import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { withAssetLock } from "../scripts/asset-publication.mjs";
import { withProbeOutput } from "../scripts/verification-run.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";

for (const kind of ["report", "asset"]) {
  function fixture() {
    const root = fixtureDirectory("ab-output-lock-");
    const outputs = join(root, "outputs");
    const report = join(outputs, "checks/last.json");
    const lock = kind === "report" ? report + ".lock.sqlite" : join(outputs, "cli-capabilities-writer.sqlite");
    let admissions = 0;
    async function run(action) {
      function work() { admissions++; action?.(); }
      if (kind === "report") await withProbeOutput(root, report, async () => work());
      else withAssetLock(root, work);
    }
    return { root, outputs, lock, run, admissions: () => admissions };
  }

  for (const issue of ["other database", "hard link", "journal", "wal", "shm"]) {
    test(kind + " lock preserves other files and refuses work for " + issue, async () => {
      const { root, outputs, lock, run, admissions } = fixture();
      mkdirSync(join(outputs, "checks"), { recursive: true });
      const protectedFile = issue === "other database" ? lock : issue === "hard link" ? join(root, "empty") : lock + "-" + issue;
      if (issue === "other database") {
        using db = new DatabaseSync(lock);
        db.exec("CREATE TABLE other (id INTEGER); INSERT INTO other VALUES (42)");
      } else if (issue === "hard link") {
        writeFileSync(protectedFile, "");
        linkSync(protectedFile, lock);
      } else writeFileSync(protectedFile, "existing file");
      const original = readFileSync(protectedFile);
      const existed = existsSync(lock);
      await assert.rejects(run(), /output lock/);
      assert.equal(admissions(), 0);
      assert.equal(existsSync(lock), existed);
      assert.deepEqual(readFileSync(protectedFile), original);
    });
  }

  for (const folder of kind === "report" ? ["outputs", "outputs/checks"] : ["outputs"]) {
    test(kind + " lock does not follow a redirected " + folder, async () => {
      const { root, run, admissions } = fixture();
      const outside = fixtureDirectory("ab-unrelated-output-");
      if (folder !== "outputs") mkdirSync(join(root, "outputs"));
      symlinkSync(outside, join(root, folder), "junction");
      const parent = kind === "report" && folder === "outputs";
      await assert.rejects(run(), parent ? /Output parent escapes the workspace/ : /Expected a generated directory/);
      assert.equal(admissions(), 0);
      assert.deepEqual(readdirSync(outside), []);
    });
  }

  test(kind + " refuses a hard-linked rollback journal even beside an empty lock", async () => {
    const { root, outputs, lock, run, admissions } = fixture();
    mkdirSync(join(outputs, "checks"), { recursive: true });
    const file = join(root, "sentinel");
    writeFileSync(file, "other");
    writeFileSync(lock, "");
    linkSync(file, lock + "-journal");
    await assert.rejects(run(), /output lock/);
    assert.equal(admissions(), 0);
    assert.equal(readFileSync(lock + "-journal", "utf8"), "other");
  });

  test(kind + " recovers an older writer's interrupted transaction", async () => {
    const { outputs, lock, run, admissions } = fixture();
    mkdirSync(join(outputs, "checks"), { recursive: true });
    const writer = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { DatabaseSync } from "node:sqlite";
      const lock = new DatabaseSync(process.argv[1]);
      lock.exec("BEGIN IMMEDIATE");
      process.exit(47);
    `, lock], { encoding: "utf8", windowsHide: true });
    assert.ifError(writer.error);
    assert.equal(writer.status, 47, writer.stderr);
    await run();
    assert.equal(admissions(), 1);
    assert.equal(existsSync(lock + "-journal"), false);
  });

  for (const swap of ["directory", "junction"]) {
    test(kind + " lock rechecks its " + swap + " before creating the database", async (t) => {
      const { root, outputs, lock, run, admissions } = fixture();
      const directory = kind === "report" ? join(outputs, "checks") : outputs;
      mkdirSync(directory, { recursive: true });
      const other = join(root, "other");
      mkdirSync(other);
      const stat = fs.lstatSync;
      let changed = false;
      mockBuiltin(t, fs, "lstatSync", (path, options) => {
        const result = stat(path, options);
        if (path === lock + "-shm" && !changed) {
          changed = true;
          fs.renameSync(directory, directory + ".previous");
          if (swap === "junction") symlinkSync(other, directory, "junction");
          else mkdirSync(directory);
        }
        return result;
      });
      await assert.rejects(run(), /generated directory/i);
      restoreBuiltins(t);
      assert.ok(changed);
      assert.equal(admissions(), 0);
      assert.deepEqual(readdirSync(directory), []);
      assert.deepEqual(readdirSync(directory + ".previous"), []);
    });
  }

  for (const problem of ["link", "sidecar"]) {
    test(kind + " loses write authority when the held lock gains a " + problem, async () => {
      const { root, outputs, lock } = fixture();
      const other = problem === "link" ? join(root, "extra") : lock + "-wal";
      function change() {
        if (problem === "link") linkSync(lock, other);
        else writeFileSync(other, "keep");
      }
      if (kind === "report") {
        const path = join(outputs, "checks/last.json");
        await withProbeOutput(root, path, async writer => {
          writer.publish({ ok: false });
          change();
          assert.throws(() => writer.publish({ ok: true }), /output lock/);
          assert.throws(() => writer.attachment("a.png").save(Buffer.from("new")), /output lock/);
        });
        assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ok: false });
        assert.equal(existsSync(join(outputs, "checks/a.png")), false);
      } else {
        mkdirSync(join(root, "assets"));
        withAssetLock(root, ({ checkOutput }) => {
          checkOutput();
          change();
          assert.throws(checkOutput, /output lock/);
        });
      }
      assert.equal(readFileSync(other, "utf8"), problem === "link" ? "" : "keep");
    });
  }

  test(kind + " releases the lock and reports the first failure when close also fails", async (t) => {
    const { run, admissions } = fixture();
    const writerError = new Error("writer failed");
    const closeError = new Error("close failed");
    const close = DatabaseSync.prototype.close;
    const release = t.mock.method(DatabaseSync.prototype, "close", function () {
      close.call(this);
      throw closeError;
    });

    await assert.rejects(run(() => { throw writerError; }), error => error === writerError);
    await assert.rejects(run(), error => error === closeError);
    assert.equal(release.mock.callCount(), 2);
    release.mock.restore();
    await run();
    assert.equal(admissions(), 3);
  });

  test(kind + " lock remains reusable by an older writer", async () => {
    const { lock, run, admissions } = fixture();
    await run();
    {
      using other = new DatabaseSync(lock);
      other.exec("BEGIN IMMEDIATE");
    }
    await run();
    assert.equal(admissions(), 2);
    assert.equal(statSync(lock).size, 0);
  });
}

test("an escaped asset check cannot authorize files after release", () => {
  const root = fixtureDirectory("ab-released-asset-");
  mkdirSync(join(root, "assets"));
  let check;
  withAssetLock(root, ({ checkOutput }) => { check = checkOutput; });
  assert.throws(check, /Output lock closed/);
});

test("a report lock cannot reserve paths belonging to another project", async () => {
  const root = fixtureDirectory("ab-lock-origin-");
  const other = fixtureDirectory("ab-lock-destination-");
  const report = join(other, "workspace", "report.json");
  await assert.rejects(withProbeOutput(root, report, async () => assert.fail("admitted")), /escapes/);
  assert.deepEqual(readdirSync(other), []);
});
