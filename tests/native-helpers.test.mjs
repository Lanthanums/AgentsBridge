import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildNative, verifyNativeBuild } from "../scripts/build-native.mjs";
import {
  nativeDirectory,
  nativeExecutable,
  nativeHelpers,
  readNativeManifest,
} from "../src/bridge/native-helpers.mjs";

function compilerFixture(t, root) {
  const systemRoot = process.env.SystemRoot;
  process.env.SystemRoot = root;
  t.after(() => {
    if (systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = systemRoot;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  const framework = join(root, "Microsoft.NET/Framework64/v4.0.30319");
  mkdirSync(framework, { recursive: true });
  const compiler = join(framework, "csc.exe");
  writeFileSync(compiler, "fixture compiler");
  return { compiler, response: join(framework, "csc.rsp") };
}

test("native runtime resolves installed manifests and preserves the legacy job host fallback", () => {
  const root = mkdtempSync(join(tmpdir(), "ab-native-helpers-"));
  const directory = join(root, nativeDirectory);
  mkdirSync(directory, { recursive: true });
  assert.equal(
    nativeExecutable(root, nativeHelpers.jobHost),
    join(directory, "jobhost.exe"),
  );
  assert.throws(() => nativeExecutable(root, nativeHelpers.windowInput), {
    code: "ENOENT",
  });

  for (const [helper, file] of [
    [nativeHelpers.jobHost, "jobhost-abcd.exe"],
    [nativeHelpers.windowInput, "window-input-abcd.exe"],
  ]) {
    const metadata = { file, sha256: "source-fingerprint" };
    writeFileSync(join(directory, helper.manifest), JSON.stringify(metadata));
    assert.deepEqual(readNativeManifest(root, helper), metadata);
    assert.equal(nativeExecutable(root, helper), join(directory, file));
  }
  writeFileSync(
    join(directory, nativeHelpers.jobHost.manifest),
    '{"file":null}',
  );
  assert.throws(
    () => nativeExecutable(root, nativeHelpers.jobHost),
    /Invalid native helper filename: current\.json/,
  );
});

test(
  "compiler failures leave no cache entry for a later build to reuse",
  { skip: process.platform !== "win32" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "ab-native-compile-"));
    compilerFixture(t, root);
    const directory = join(root, nativeDirectory);
    mkdirSync(join(root, "native"));
    for (const { name } of Object.values(nativeHelpers)) {
      writeFileSync(join(root, "native", `${name}.cs`), `fixture ${name}`);
    }
    const interruption = new Error("fixture compiler interruption");
    let calls = 0;
    t.mock.method(childProcess, "execFileSync", (_compiler, args) => {
      const output = args
        .find((argument) => argument.startsWith("/out:"))
        .slice(5);
      if (++calls === 1) {
        writeFileSync(output, "partial compiler result");
        throw interruption;
      }
      writeFileSync(output, "complete compiler result");
    });
    syncBuiltinESMExports();
    assert.throws(
      () => buildNative(root),
      (error) => error === interruption,
    );
    assert.deepEqual(readdirSync(directory), []);
    const files = buildNative(root);
    assert.equal(calls, 3);
    for (const helper of Object.values(nativeHelpers)) {
      const executable = nativeExecutable(root, helper);
      assert.equal(existsSync(executable), true);
      assert.equal(
        readFileSync(executable, "utf8"),
        "complete compiler result",
      );
    }
    verifyNativeBuild(root, files);
    assert.equal(Object.keys(files).length, 4);
    assert.deepEqual(buildNative(root), files);
    assert.equal(calls, 3);
    writeFileSync(nativeExecutable(root, nativeHelpers.jobHost), "damaged");
    assert.throws(() => verifyNativeBuild(root, files), /Native build output changed/);
    assert.deepEqual(buildNative(root), files);
    assert.equal(calls, 4);
    verifyNativeBuild(root, files);
  },
);

test(
  "an interrupted native manifest write preserves the previous publication",
  { skip: process.platform !== "win32" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "ab-native-manifest-write-"));
    compilerFixture(t, root);
    const directory = join(root, nativeDirectory);
    mkdirSync(directory, { recursive: true });
    mkdirSync(join(root, "native"));
    const code = "fixture native source";
    const sha256 = createHash("sha256").update(code).digest("hex").slice(0, 12);
    const executable = `jobhost-${sha256}.exe`;
    writeFileSync(join(root, "native", "jobhost.cs"), code);
    writeFileSync(join(root, "native", "window-input.cs"), code);
    writeFileSync(join(directory, executable), "fixture compiler result");
    const manifest = join(directory, nativeHelpers.jobHost.manifest);
    const old = '{"file":"jobhost-previous.exe","sha256":"previous"}';
    writeFileSync(manifest, old);
    const open = fs.openSync;
    const write = fs.writeFileSync;
    const error = new Error("fixture write interruption");
    const binary = "fixture compiler result";
    const binaryDigest = createHash("sha256").update(binary).digest("hex");
    t.mock.method(childProcess, "execFileSync", (_compiler, args) => {
      const output = args.find((argument) => argument.startsWith("/out:")).slice(5);
      writeFileSync(output, binary);
    });
    let pendingFd;
    t.mock.method(fs, "openSync", (file, ...args) => {
      const fd = open(file, ...args);
      if (
        typeof file === "string" &&
        file.startsWith(manifest + ".") &&
        args[0] === "wx"
      )
        pendingFd = fd;
      return fd;
    });
    t.mock.method(fs, "writeFileSync", (file, value, options) => {
      if (file === pendingFd) {
        write(file, "{", options);
        throw error;
      }
      return write(file, value, options);
    });
    syncBuiltinESMExports();
    assert.throws(
      () => buildNative(root),
      (failure) => failure === error,
    );
    assert.equal(readFileSync(manifest, "utf8"), old);
    assert.deepEqual(
      readdirSync(directory).sort(),
      [
        nativeHelpers.jobHost.manifest,
        executable,
        `jobhost-${binaryDigest}.exe`,
        `window-input-${binaryDigest}.exe`,
      ].sort(),
    );
  },
);

test("native cache reuse requires the same compiler recipe and captured source", {
  skip: process.platform !== "win32",
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), "ab-native-recipe-"));
  const { compiler, response } = compilerFixture(t, root);
  const sources = join(root, "native");
  mkdirSync(sources);
  for (const helper of Object.values(nativeHelpers))
    writeFileSync(join(sources, `${helper.name}.cs`), helper.name);
  const captured = [];
  let changeRecipeDuringBuild = false;
  t.mock.method(childProcess, "execFileSync", (exe, args, { cwd }) => {
    assert.equal(exe, compiler);
    const source = args.at(-1);
    const output = args.find((argument) => argument.startsWith("/out:")).slice(5);
    assert.ok(source.startsWith(cwd));
    captured.push(readFileSync(source, "utf8"));
    writeFileSync(output, `compiled ${captured.at(-1)}`);
    if (changeRecipeDuringBuild) {
      changeRecipeDuringBuild = false;
      writeFileSync(response, "updated while the compiler ran");
    }
  });
  syncBuiltinESMExports();
  const first = buildNative(root);
  assert.deepEqual(buildNative(root), first);
  assert.deepEqual(captured, ["jobhost", "window-input"]);
  writeFileSync(response, "new flags");
  changeRecipeDuringBuild = true;
  assert.throws(() => buildNative(root), /Native compiler inputs changed during the build/);
  verifyNativeBuild(root, first);
  assert.notDeepEqual(buildNative(root), first);
  assert.deepEqual(captured, ["jobhost", "window-input", "jobhost", "window-input", "jobhost", "window-input"]);
});
