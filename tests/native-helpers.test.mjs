import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { fixtureEnvironment } from "./fixtures/environment.mjs";
import { readCliCapabilities } from "../src/bridge/probed.mjs";
import { hasDesktopEntry } from "../src/bridge/version.mjs";
import { buildNative, nativeBuildInputs, verifyNativeBuild } from "../scripts/build-native.mjs";
import {
  nativeDirectory,
  nativeExecutable,
  nativeHelpers,
  parseNativeManifest,
  readNativeManifest,
} from "../src/bridge/native-helpers.mjs";

function compilerFixture(t, root) {
  fixtureEnvironment(t, { SystemRoot: root });
  const framework = join(root, "Microsoft.NET/Framework64/v4.0.30319");
  mkdirSync(framework, { recursive: true });
  const compiler = join(framework, "csc.exe");
  writeFileSync(compiler, "fixture compiler");
  return { compiler, response: join(framework, "csc.rsp") };
}

function nativeSources(root, contents = helper => helper.name) {
  mkdirSync(join(root, "native"));
  for (const { helper, path } of nativeBuildInputs) writeFileSync(join(root, path), contents(helper));
}

test("native sources keep the runtime's helper identities and cannot change between builds", () => {
  assert.ok(Object.isFrozen(nativeBuildInputs));
  const helpers = Object.values(nativeHelpers);
  assert.equal(nativeBuildInputs.length, helpers.length);
  for (const [index, input] of nativeBuildInputs.entries()) {
    assert.ok(Object.isFrozen(input));
    assert.equal(input.helper, helpers[index]);
  }
});

test("native runtime resolves installed manifests and preserves the legacy job host fallback", () => {
  const root = fixtureDirectory("ab-native-helpers-");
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
    const root = fixtureDirectory("ab-native-compile-");
    compilerFixture(t, root);
    const directory = join(root, nativeDirectory);
    nativeSources(root, helper => `fixture ${helper.name}`);
    const interruption = new Error("fixture compiler interruption");
    let calls = 0;
    mockBuiltin(t, childProcess, "execFileSync", (_compiler, args, { cwd }) => {
      const output = args
        .find((argument) => argument.startsWith("/out:"))
        .slice(5);
      if (++calls === 1) {
        writeFileSync(output, "partial compiler result");
        writeFileSync(join(cwd, "compiler.log"), "diagnostic");
        throw interruption;
      }
      writeFileSync(output, "complete compiler result");
    });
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
    const root = fixtureDirectory("ab-native-manifest-write-");
    compilerFixture(t, root);
    const directory = join(root, nativeDirectory);
    mkdirSync(directory, { recursive: true });
    const code = "fixture native source";
    const sha256 = createHash("sha256").update(code).digest("hex").slice(0, 12);
    const executable = `jobhost-${sha256}.exe`;
    nativeSources(root, () => code);
    writeFileSync(join(directory, executable), "fixture compiler result");
    const manifest = join(directory, nativeHelpers.jobHost.manifest);
    const old = '{"file":"jobhost-previous.exe","sha256":"previous"}';
    writeFileSync(manifest, old);
    const open = fs.openSync;
    const write = fs.writeFileSync;
    const error = new Error("fixture write interruption");
    const binary = "fixture compiler result";
    const binaryDigest = createHash("sha256").update(binary).digest("hex");
    mockBuiltin(t, childProcess, "execFileSync", (_compiler, args) => {
      const output = args.find((argument) => argument.startsWith("/out:")).slice(5);
      writeFileSync(output, binary);
    });
    let pendingFd;
    mockBuiltin(t, fs, "openSync", (file, ...args) => {
      const fd = open(file, ...args);
      if (
        typeof file === "string" &&
        file.startsWith(manifest + ".") &&
        args[0] === "wx"
      )
        pendingFd = fd;
      return fd;
    });
    mockBuiltin(t, fs, "writeFileSync", (file, value, options) => {
      if (file === pendingFd) {
        write(file, "{", options);
        throw error;
      }
      return write(file, value, options);
    });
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
  const root = fixtureDirectory("ab-native-recipe-");
  const { compiler, response } = compilerFixture(t, root);
  nativeSources(root);
  const captured = [];
  let changeRecipeDuringBuild = false;
  mockBuiltin(t, childProcess, "execFileSync", (exe, args, { cwd }) => {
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

test("missing path components and native helper fallback have distinct error policies", (t) => {
  const root = fixtureDirectory("ab-error-policies-");
  let failure;
  mockBuiltin(t, fs, "readFileSync", () => { throw failure; });
  for (const code of ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EBUSY", undefined, 1]) {
    failure = Object.assign(new Error("read failed"), { code });
    const original = (error) => error === failure;
    if (code === "ENOENT" || code === "ENOTDIR") {
      assert.equal(readCliCapabilities(root), null);
      assert.equal(hasDesktopEntry(root), false);
    } else {
      assert.throws(() => readCliCapabilities(root), original);
      assert.throws(() => hasDesktopEntry(root), original);
    }
    if (code === "ENOENT")
      assert.equal(nativeExecutable(root, nativeHelpers.jobHost), join(root, nativeDirectory, "jobhost.exe"));
    else assert.throws(() => nativeExecutable(root, nativeHelpers.jobHost), original);
    assert.throws(() => nativeExecutable(root, nativeHelpers.windowInput), original);
  }
});

test("a missing or relative compiler root is diagnosed before touching outputs", {
  skip: process.platform !== "win32",
}, (t) => {
  const root = fixtureDirectory("ab-compiler-root-");
  compilerFixture(t, root);
  const compile = mockBuiltin(t, childProcess, "execFileSync", () => assert.fail("unexpected compiler"));
  for (const value of [undefined, "", "./relative"]) {
    fixtureEnvironment(t, { SystemRoot: value });
    assert.throws(() => buildNative(root), /absolute SystemRoot/);
  }
  assert.equal(compile.mock.callCount(), 0);
  assert.equal(existsSync(join(root, "dist")), false);
});

test("a linked build parent cannot redirect native compilation outside the checkout", {
  skip: process.platform !== "win32",
}, (t) => {
  const outer = fixtureDirectory("ab-compiler-output-");
  const root = join(outer, "root");
  const external = join(outer, "external");
  mkdirSync(root);
  mkdirSync(external);
  compilerFixture(t, root);
  nativeSources(root);
  const compile = mockBuiltin(t, childProcess, "execFileSync", () => assert.fail("unexpected compiler"));
  fs.symlinkSync(external, join(root, "dist"), "junction");
  assert.throws(() => buildNative(root), /Output parent escapes the workspace/);
  const leaf = join(outer, "leaf");
  mkdirSync(join(leaf, "dist"), { recursive: true });
  nativeSources(leaf);
  fs.symlinkSync(external, join(leaf, nativeDirectory), "junction");
  assert.throws(() => buildNative(leaf), /Expected a generated directory/);
  assert.deepEqual(readdirSync(external), []);
  assert.equal(compile.mock.callCount(), 0);
});

test("native helpers cannot adopt a different directory after selection", {
  skip: process.platform !== "win32",
}, t => {
  const root = fixtureDirectory("ab-native-switch-");
  compilerFixture(t, root);
  nativeSources(root);
  const directory = join(root, nativeDirectory);
  const stat = fs.lstatSync;
  let changed = false;
  mockBuiltin(t, fs, "lstatSync", (path, options) => {
    const result = stat(path, options);
    if (!changed && path === directory && result) {
      changed = true;
      fs.renameSync(directory, directory + "-old");
      mkdirSync(directory);
    }
    return result;
  });
  const compile = mockBuiltin(t, childProcess, "execFileSync", (_compiler, args) => {
    writeFileSync(args.find(arg => arg.startsWith("/out:")).slice(5), "synthetic binary");
  });
  assert.throws(() => buildNative(root), /generated directory changed/i);
  assert.ok(changed);
  assert.equal(compile.mock.callCount(), 0);
  assert.deepEqual(readdirSync(directory), []);
});

test("compiler failure retains priority even when its temporary directory is replaced", {
  skip: process.platform !== "win32",
}, (t) => {
  const root = fixtureDirectory("ab-compiler-cleanup-");
  compilerFixture(t, root);
  nativeSources(root);
  const failure = new Error("compiler failed");
  let marker;
  mockBuiltin(t, childProcess, "execFileSync", (_compiler, _args, { cwd }) => {
    fs.renameSync(cwd, join(root, "moved"));
    mkdirSync(cwd);
    marker = join(cwd, "preserve");
    writeFileSync(marker, "another owner");
    throw failure;
  });
  assert.throws(() => buildNative(root), (error) => error === failure);
  assert.equal(readFileSync(marker, "utf8"), "another owner");
  assert.equal(existsSync(join(root, nativeDirectory, nativeHelpers.jobHost.manifest)), false);
});

test("a successful compiler exit without a usable file cannot publish a native manifest", {
  skip: process.platform !== "win32",
}, (t) => {
  const root = fixtureDirectory("ab-compiler-empty-");
  compilerFixture(t, root);
  nativeSources(root);
  mockBuiltin(t, childProcess, "execFileSync", (_compiler, args) => {
    const path = args.find((argument) => argument.startsWith("/out:")).slice(5);
    writeFileSync(path, "");
  });
  assert.throws(() => buildNative(root), /Invalid native compiler output/);
  assert.deepEqual(readdirSync(join(root, nativeDirectory)), []);
});

test("legacy native file names stay local even when extra metadata is present", () => {
  const helper = nativeHelpers.jobHost;
  const legacy = { file: "旧版 jobhost.EXE", sha256: "12 characters", extra: { build: "v2" } };
  assert.deepEqual(parseNativeManifest(JSON.stringify(legacy), helper), legacy);
  for (const file of ["../other.exe", "parent\\other.exe", "dir:alternate.exe", "a\0b.exe", true, ["x.exe"]])
    assert.throws(() => parseNativeManifest(JSON.stringify({ file }), helper), /Invalid native helper filename/);
});

test("native build verification requires usable executables even for matching file digests", {
  skip: process.platform !== "win32",
}, () => {
  const root = fixtureDirectory("ab-native-invalid-record-");
  const folder = join(root, nativeDirectory);
  mkdirSync(folder, { recursive: true });
  const files = {};
  const write = (name, content) => {
    writeFileSync(join(folder, name), content);
    files[nativeDirectory + "/" + name] = createHash("sha256").update(content).digest("hex");
  };
  for (const helper of Object.values(nativeHelpers)) {
    const binarySha256 = createHash("sha256").update("").digest("hex");
    const file = helper.name + "-" + binarySha256 + ".exe";
    write(file, "");
    write(helper.manifest, JSON.stringify({ file, binarySha256 }));
  }
  assert.throws(() => verifyNativeBuild(root, files), /Native build output changed/);
  for (const value of [null, 1, [], "1234", ["a", "b", "c", "d"]])
    assert.throws(() => verifyNativeBuild(root, value), /Native build record is incomplete/);
});

test("native compilation cannot certify a helper built from a changed scratch source", {
  skip: process.platform !== "win32",
}, (t) => {
  const root = fixtureDirectory("ab-native-input-");
  compilerFixture(t, root);
  nativeSources(root);
  const compile = mockBuiltin(t, childProcess, "execFileSync", (_compiler, args) => {
    const source = args.at(-1);
    const output = args.find((argument) => argument.startsWith("/out:")).slice(5);
    writeFileSync(source, Buffer.alloc(readFileSync(source).length, 32));
    writeFileSync(output, "not from the captured input");
  });
  assert.throws(() => buildNative(root), /Publication candidate changed/);
  assert.equal(compile.mock.callCount(), 1);
  assert.deepEqual(readdirSync(join(root, nativeDirectory)), []);
});
