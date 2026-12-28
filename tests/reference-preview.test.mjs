import assert from "node:assert/strict";
import { existsSync, readdirSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { _electron } from "playwright";
import { withProbeOutput } from "../scripts/verification-run.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { fixtureTempDirectory } from "./fixtures/environment.mjs";

const preview = new URL("../scripts/verify-reference-preview.mjs", import.meta.url);

function importPreview(t, root, stage, build) {
  const entry = preview.href + "?" + stage;
  const modules = new Map([
    ["../src/bridge/discover.mjs", `export const projectRoot = ${JSON.stringify(root)};`],
    ["electron", build === undefined ? 'throw new Error("unexpected Electron import");'
      : stage === "binary" ? 'throw new Error("binary failed");' : ""],
  ]);
  if (build) {
    fixtureTempDirectory(t, root);
    modules.set("esbuild", build);
  }
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (context.parentURL === entry && modules.has(name)) return {
        url: "data:text/javascript," + encodeURIComponent(modules.get(name)), shortCircuit: true,
      };
      return next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  return import(entry);
}

test("importing the reference preview never loads Electron or invalidates a report", async (t) => {
  const root = fixtureDirectory("ab-preview-import-");
  await importPreview(t, root, "import");
  assert.deepEqual(readdirSync(root), []);
});

test("a competing reference preview never erases the active fixture's evidence", async (t) => {
  const root = fixtureDirectory("ab-preview-lock-");
  const path = join(root, "outputs/reference-preview/report.json");
  const { verifyReferencePreview } = await importPreview(t, root, "competing");
  await withProbeOutput(root, path, async () => {
    writeFileSync(path, '{"ok":false,"phase":"current"}');
    await assert.rejects(verifyReferencePreview(), /PROBE_ALREADY_RUNNING/);
    assert.equal(readFileSync(path, "utf8"), '{"ok":false,"phase":"current"}');
  });
});

for (const stage of ["binary", "build", "empty", "extra", "launch", "window"]) {
  test(`reference preview retains ${stage} failures and the correct workspace`, async (t) => {
    const root = fixtureDirectory("ab-preview-qa-");
    const report = join(root, "outputs/reference-preview/report.json");
    mkdirSync(dirname(report), { recursive: true });
    writeFileSync(report, '{"ok":true}');
    const read = () => JSON.parse(readFileSync(report, "utf8"));
    let closed = 0;
    t.mock.method(_electron, "launch", async () => {
      assert.equal(read().ok, false);
      if (stage === "launch") throw new Error("launch failed");
      return {
        firstWindow() { throw new Error("window failed"); },
        async close() { closed++; throw new Error("close failed"); },
      };
    });
    const { verifyReferencePreview } = await importPreview(t, root, stage, `export async function build() {
        if ("${stage}" === "build") throw new Error("build failed");
        if ("${stage}" === "empty") return { outputFiles: [] };
        if ("${stage}" === "extra") return { outputFiles: [{ text: "" }, { text: "" }] };
        return { outputFiles: [{ text: "" }] };
      }`);
    const message = stage === "empty" || stage === "extra" ? "Expected one bundled reference preview" : stage + " failed";
    await assert.rejects(verifyReferencePreview(), { message });
    const result = read();
    assert.equal(result.ok, false);
    assert.equal(result.error, message);
    assert.equal(closed, Number(stage === "window"));
    assert.deepEqual(result.cleanup_errors, closed ? ["close failed"] : undefined);
    if (stage === "binary") assert.equal(result.workspace_path, undefined);
    else {
      assert.equal(dirname(result.workspace_path), root);
      assert.ok(existsSync(join(result.workspace_path, "main.cjs")));
    }
  });
}

for (const change of ["bytes", "file", "workspace"]) {
  test("reference preview rejects changed " + change + " before launching Electron", async (t) => {
    const root = fixtureDirectory("ab-preview-version-");
    const launch = t.mock.method(_electron, "launch", () => assert.fail("unverified launch"));
    const { verifyReferencePreview } = await importPreview(t, root, change, `
      import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      export async function build() {
        const root = ${JSON.stringify(root)};
        const dir = join(root, readdirSync(root).find((name) => name.startsWith("ab-reference-preview-")));
        const path = join(dir, "main.cjs");
        const bytes = readFileSync(path);
        if ("${change}" === "workspace") {
          renameSync(dir, dir + "-old");
          mkdirSync(dir);
          linkSync(join(dir + "-old", "main.cjs"), path);
        } else if ("${change}" === "file") {
          renameSync(path, path + ".old");
          writeFileSync(path, bytes);
        } else writeFileSync(path, Buffer.alloc(bytes.length, 32));
        return { outputFiles: [{ text: "" }] };
      }
    `);
    const error = change === "workspace" ? /INVALID_TEMPORARY_DIRECTORY/ : /Publication candidate changed/;
    await assert.rejects(verifyReferencePreview(), error);
    assert.equal(launch.mock.callCount(), 0);
    const result = JSON.parse(readFileSync(join(root, "outputs/reference-preview/report.json"), "utf8"));
    assert.equal(result.ok, false);
    assert.match(result.error, error);
    assert.ok(existsSync(join(result.workspace_path, "main.cjs")));
  });
}

test("the reference preview closes a launched app whose input changed during launch", async (t) => {
  const root = fixtureDirectory("ab-preview-launch-");
  const { verifyReferencePreview } = await importPreview(t, root, "started",
    'export async function build() { return { outputFiles: [{ text: "" }] }; }');
  const close = t.mock.fn();
  t.mock.method(_electron, "launch", async ({ args: [main] }) => {
    writeFileSync(main, "changed during launch");
    return { close, firstWindow: () => assert.fail("unverified window") };
  });
  await assert.rejects(verifyReferencePreview(), /Publication candidate changed/);
  assert.equal(close.mock.callCount(), 1);
  const report = JSON.parse(readFileSync(join(root, "outputs/reference-preview/report.json"), "utf8"));
  assert.equal(report.ok, false);
  assert.equal(readFileSync(join(report.workspace_path, "main.cjs"), "utf8"), "changed during launch");
});
