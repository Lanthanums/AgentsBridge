import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { directoryDigest } from "../scripts/artifact-files.mjs";
import {
  buildSourceDigest,
  stagedBuildDirectories,
  stagedRuntimeDigests,
  stagedRuntimeFiles,
  verifyBuildStamp,
  verifyStagedBuild,
  writeBuildStamp,
} from "../scripts/build-stamp.mjs";
import { nativeDirectory, nativeHelpers } from "../src/bridge/native-helpers.mjs";
import { readAppManifest } from "../src/bridge/version.mjs";

const hash = (contents) => createHash("sha256").update(contents).digest("hex");

function fixture(t, main = "dist/desktop/fixture.js") {
  const root = mkdtempSync(join(tmpdir(), "ab-build-stamp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, content) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  write("package.json", JSON.stringify({
    name: "fixture",
    version: "2.0.0",
    private: true,
    type: "module",
    main,
    imports: { "#bridge/*": "./src/bridge/*" },
    scripts: { build: "fixture" },
  }));
  for (const path of [
    "package-lock.json",
    "scripts/artifact-files.mjs",
    "scripts/build.mjs",
    "scripts/build-native.mjs",
    "scripts/build-stamp.mjs",
    "scripts/generated-directory.mjs",
    "scripts/staged-runtime-imports.mjs",
    "src/ui/main.tsx",
    "native/jobhost.cs",
    ...stagedRuntimeFiles,
  ]) write(path, path);
  for (const directory of stagedBuildDirectories) write(`${directory}/fixture.js`, directory);
  const native = {};
  if (process.platform === "win32") {
    for (const helper of Object.values(nativeHelpers)) {
      const binarySha256 = hash(helper.name);
      const file = `${helper.name}-${binarySha256}.exe`;
      const manifest = `${nativeDirectory}/${helper.manifest}`;
      const executable = `${nativeDirectory}/${file}`;
      const contents = JSON.stringify({ file, binarySha256 });
      write(manifest, contents);
      write(executable, helper.name);
      native[manifest] = hash(contents);
      native[executable] = binarySha256;
    }
  }
  const stamp = {
    source: buildSourceDigest(root),
    output: {
      ...Object.fromEntries(stagedBuildDirectories.map((directory) => [
        directory, directoryDigest(join(root, directory)),
      ])),
      ...stagedRuntimeDigests(root),
    },
    native,
  };
  writeBuildStamp(root, stamp);
  return { root, stamp, write };
}

function stageBuild(root) {
  const stage = join(root, "stage");
  for (const path of ["dist", "src/bridge"])
    cpSync(join(root, path), join(stage, path), { recursive: true });
  for (const path of stagedRuntimeFiles) {
    const target = join(stage, path);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, path), target);
  }
  writeFileSync(join(stage, "package.json"), JSON.stringify(readAppManifest(join(root, "package.json"))));
  return stage;
}

test("build stamp binds the published bundle to its recipe and source tree", (t) => {
  const { root, stamp, write } = fixture(t);
  assert.deepEqual(verifyBuildStamp(root), stamp);
  write("scripts/build.mjs", "updated recipe");
  assert.throws(() => verifyBuildStamp(root), /Build differs from source/);
});

test("build stamp publication rejects replaced inputs or outputs and preserves the previous stamp", (t) => {
  const { root, stamp, write } = fixture(t);
  const path = join(root, "dist/build-stamp.json");
  const previous = readFileSync(path, "utf8");
  write("src/ui/main.tsx", "changed after the build started");
  assert.throws(() => writeBuildStamp(root, stamp), /changed during the build/);
  assert.equal(readFileSync(path, "utf8"), previous);
  write("src/ui/main.tsx", "src/ui/main.tsx");
  write("dist/ui/fixture.js", "output from another build");
  assert.throws(() => writeBuildStamp(root, stamp), /changed during the build/);
  assert.equal(readFileSync(path, "utf8"), previous);
});

test("staging verifies its own files and rechecks the source before publication", (t) => {
  const { root, stamp, write } = fixture(t);
  const stage = stageBuild(root);
  assert.doesNotThrow(() => verifyStagedBuild(root, stage, stamp));
  write("stage/dist/desktop/fixture.js", "different desktop entry point");
  assert.throws(() => verifyStagedBuild(root, stage, stamp), /changed while staging/);
  write("stage/dist/desktop/fixture.js", "dist/desktop");
  write("native/jobhost.cs", "changed during packaging");
  assert.throws(() => verifyStagedBuild(root, stage, stamp), /changed while staging/);
});

test("publication rejects a manifest entry available only in the checkout", (t) => {
  const { root, stamp, write } = fixture(t, "dev-entry.mjs");
  write("dev-entry.mjs", "checkout only");
  assert.throws(() => verifyStagedBuild(root, stageBuild(root), stamp), /no desktop entry point/);
});

test("the staged bridge at the public MCP path is bound to the build stamp", (t) => {
  const { root, stamp, write } = fixture(t);
  const stage = stageBuild(root);
  assert.doesNotThrow(() => verifyStagedBuild(root, stage, stamp));
  write("stage/src/bridge/mcp.mjs", "unverified entry point");
  assert.throws(() => verifyStagedBuild(root, stage, stamp), /changed while staging/);
});

test("directly copied runtime modules are bound to the recorded build and the staged bytes", (t) => {
  const { root, stamp, write } = fixture(t);
  const stage = stageBuild(root);
  assert.doesNotThrow(() => verifyStagedBuild(root, stage, stamp));
  for (const path of stagedRuntimeFiles) {
    write(`stage/${path}`, "different runtime module");
    assert.throws(() => verifyStagedBuild(root, stage, stamp), /changed while staging/);
    write(`stage/${path}`, path);
  }
  write("scripts/scoped-send.mjs", "changed after the build");
  assert.throws(() => verifyBuildStamp(root), /Build differs from source/);
});

test("staging rejects a parallel bridge tree even when the published files match", (t) => {
  const { root, stamp, write } = fixture(t);
  const stage = stageBuild(root);
  write("stage/dist/bridge/fixture.js", "src/bridge");
  assert.throws(() => verifyStagedBuild(root, stage, stamp), /obsolete dist\/bridge copy/);
});

test("staging rejects a missing or redirected bridge import mapping", (t) => {
  const { root, stamp, write } = fixture(t);
  const stage = stageBuild(root);
  const manifest = readAppManifest(join(root, "package.json"));
  for (const imports of [undefined, { "#bridge/*": "./dist/bridge/*" }]) {
    write("stage/package.json", JSON.stringify({ ...manifest, imports }));
    assert.throws(() => verifyStagedBuild(root, stage, stamp), /Staged application manifest differs from source/);
  }
});

test("staging rejects a changed native file even if the application bundles match", {
  skip: process.platform !== "win32",
}, (t) => {
  const { root, stamp, write } = fixture(t);
  const stage = stageBuild(root);
  const executable = Object.keys(stamp.native).find((path) => path.endsWith(".exe"));
  write(`stage/${executable}`, "changed on copy");
  assert.throws(() => verifyStagedBuild(root, stage, stamp), /Native build output changed/);
});
