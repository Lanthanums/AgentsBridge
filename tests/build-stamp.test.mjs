import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { sealNativeRelease, desktopReleaseBuild } from "../scripts/release-native.mjs";
import { directoryDigest } from "../scripts/artifact-files.mjs";
import {
  buildSourceDigest,
  bundledDirectories,
  desktopBundle,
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

function fixture(main = "dist/desktop/fixture.js") {
  const root = fixtureDirectory("ab-build-stamp-");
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
    "scripts/source-files.mjs",
    "scripts/source-operations.mjs",
    "scripts/staged-runtime-imports.mjs",
    "scripts/temporary-directory.mjs",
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

test("build stamp binds the published bundle to its recipe and source tree", () => {
  const { root, stamp, write } = fixture();
  assert.deepEqual(verifyBuildStamp(root), stamp);
  for (const input of ["scripts/temporary-directory.mjs", "scripts/source-files.mjs"]) {
    write(input, "changed build input");
    assert.throws(() => verifyBuildStamp(root), /Build differs from source/);
    write(input, input);
  }
  write("scripts/build.mjs", "updated recipe");
  assert.throws(() => verifyBuildStamp(root), /Build differs from source/);
});

test("build stamp publication rejects replaced inputs or outputs and preserves the previous stamp", () => {
  const { root, stamp, write } = fixture();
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

test("staging verifies its own files and rechecks the source before publication", () => {
  const { root, stamp, write } = fixture();
  const stage = stageBuild(root);
  assert.doesNotThrow(() => verifyStagedBuild(root, stage, stamp));
  write("stage/dist/desktop/fixture.js", "different desktop entry point");
  assert.throws(() => verifyStagedBuild(root, stage, stamp), /changed while staging/);
  write("stage/dist/desktop/fixture.js", "dist/desktop");
  write("native/jobhost.cs", "changed during packaging");
  assert.throws(() => verifyStagedBuild(root, stage, stamp), /changed while staging/);
});

test("publication rejects a manifest entry available only in the checkout", () => {
  const { root, stamp, write } = fixture("dev-entry.mjs");
  write("dev-entry.mjs", "checkout only");
  assert.throws(() => verifyStagedBuild(root, stageBuild(root), stamp), /no desktop entry point/);
});

test("the staged bridge at the public MCP path is bound to the build stamp", () => {
  const { root, stamp, write } = fixture();
  const stage = stageBuild(root);
  assert.doesNotThrow(() => verifyStagedBuild(root, stage, stamp));
  write("stage/src/bridge/mcp.mjs", "unverified entry point");
  assert.throws(() => verifyStagedBuild(root, stage, stamp), /changed while staging/);
});

test("directly copied runtime modules are bound to the recorded build and the staged bytes", () => {
  const { root, stamp, write } = fixture();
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

test("staging rejects a parallel bridge tree even when the published files match", () => {
  const { root, stamp, write } = fixture();
  const stage = stageBuild(root);
  write("stage/dist/bridge/fixture.js", "src/bridge");
  assert.throws(() => verifyStagedBuild(root, stage, stamp), /obsolete dist\/bridge copy/);
});

test("staging rejects a missing or redirected bridge import mapping", () => {
  const { root, stamp, write } = fixture();
  const stage = stageBuild(root);
  const manifest = readAppManifest(join(root, "package.json"));
  for (const imports of [undefined, { "#bridge/*": "./dist/bridge/*" }]) {
    write("stage/package.json", JSON.stringify({ ...manifest, imports }));
    assert.throws(() => verifyStagedBuild(root, stage, stamp), /Staged application manifest differs from source/);
  }
});

test("staging rejects a changed native file even if the application bundles match", {
  skip: process.platform !== "win32",
}, () => {
  const { root, stamp, write } = fixture();
  const stage = stageBuild(root);
  const executable = Object.keys(stamp.native).find((path) => path.endsWith(".exe"));
  write(`stage/${executable}`, "changed on copy");
  assert.throws(() => verifyStagedBuild(root, stage, stamp), /Native build output changed/);
});

test("building and staging share immutable output and preload locations", () => {
  for (const item of [desktopBundle, bundledDirectories, stagedBuildDirectories, stagedRuntimeFiles])
    assert.ok(Object.isFrozen(item));
});

test("publication validates the serialized stamp before replacing the working record", () => {
  const { root, stamp } = fixture();
  const file = join(root, "dist/build-stamp.json");
  const previous = readFileSync(file);
  const divergent = { ...stamp, toJSON() { return { ...stamp, output: {} }; } };
  assert.throws(() => writeBuildStamp(root, divergent), /changed during the build/);
  assert.deepEqual(readFileSync(file), previous);
  assert.deepEqual(verifyBuildStamp(root), stamp);
});

test("unknown or incomplete output claims are rejected on disk, on write, and during staging", () => {
  const { root, stamp, write } = fixture();
  const stage = stageBuild(root);
  for (const output of [
    { ...stamp.output, "dist/extra.js": hash("unverified") },
    { ...stamp.output, [stagedRuntimeFiles[0]]: null }, null, [], {},
  ]) {
    const record = { ...stamp, output };
    assert.throws(() => writeBuildStamp(root, record), /changed during the build/);
    write("dist/build-stamp.json", JSON.stringify(record));
    assert.throws(() => verifyBuildStamp(root), /Build differs from source/);
    assert.throws(() => verifyStagedBuild(root, stage, record), /changed while staging/);
  }
});

test("desktop release reuses one frozen native payload even after a different valid local compile", {
  skip: process.platform !== "win32",
}, () => {
  const { root, write, stamp } = fixture();
  assert.throws(() => desktopReleaseBuild(root), /seal:native/);
  const first = sealNativeRelease(root);
  assert.deepEqual(sealNativeRelease(root), first);
  assert.equal(directoryDigest(first.nativeRoot), first.sha256);
  assert.throws(() => desktopReleaseBuild(root, "0".repeat(64)), /fingerprint/);
  const helper = nativeHelpers.jobHost;
  const manifest = `${nativeDirectory}/${helper.manifest}`;
  const original = Object.keys(stamp.native).find(file => file.endsWith(".exe") && file.includes(helper.name));
  const binary = "local compiler timestamp differs";
  const binarySha256 = hash(binary);
  const file = `${helper.name}-${binarySha256}.exe`;
  const replacement = JSON.stringify({ file, binarySha256 });
  const native = { ...stamp.native, [manifest]: hash(replacement), [`${nativeDirectory}/${file}`]: binarySha256 };
  delete native[original];
  write(manifest, replacement);
  write(`${nativeDirectory}/${file}`, binary);
  writeBuildStamp(root, { ...stamp, native });
  assert.deepEqual(verifyBuildStamp(root).native, native);
  assert.throws(() => sealNativeRelease(root), /already sealed/);
  const released = desktopReleaseBuild(root, first.sha256);
  assert.deepEqual(released.stamp, stamp);
  assert.equal(readFileSync(join(released.nativeRoot, original), "utf8"), helper.name);
  const stage = stageBuild(root);
  assert.throws(() => verifyStagedBuild(root, stage, released.stamp), /Unexpected native files/);
  unlinkSync(join(stage, nativeDirectory, file));
  assert.throws(() => verifyStagedBuild(root, stage, released.stamp), /Native build output changed/);
  for (const key of Object.keys(released.stamp.native))
    cpSync(join(released.nativeRoot, key), join(stage, key));
  verifyStagedBuild(root, stage, released.stamp);
  writeFileSync(join(released.nativeRoot, original), "changed");
  assert.throws(() => desktopReleaseBuild(root), /Native build output changed/);
  assert.throws(() => sealNativeRelease(root), /Native build output changed/);
  assert.equal(readFileSync(join(released.nativeRoot, original), "utf8"), "changed");
});

test("a native release rejects added files and cannot be carried to changed sources", {
  skip: process.platform !== "win32",
}, () => {
  const { root, write, stamp } = fixture();
  const { nativeRoot } = sealNativeRelease(root);
  write("native/jobhost.cs", "edited");
  writeBuildStamp(root, { ...stamp, source: buildSourceDigest(root) });
  assert.throws(() => desktopReleaseBuild(root), /source/);
  write("native/jobhost.cs", "native/jobhost.cs");
  writeBuildStamp(root, stamp);
  writeFileSync(join(nativeRoot, "untracked.exe"), "extra");
  assert.throws(() => desktopReleaseBuild(root), /Unexpected/);
});
