import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs, {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { missingDocumentationLinks } from "./fixtures/manual-links.mjs";
import { checkSubscriptions } from "./fixtures/desktop-subscriptions.mjs";
import { childEnvironment } from "../src/bridge/launch-environment.mjs";
import { desktopPreloadFile, rendererBundle } from "../src/bridge/runtime-descriptor.mjs";
import { createTemporaryDirectory } from "../scripts/temporary-directory.mjs";
import { desktopIpcChannels } from "../src/desktop/ipc-contract.mjs";
import { registerDesktopIpc } from "../src/desktop/ipc-host.mjs";
import { createArtifactStage, directoryDigest } from "../scripts/artifact-files.mjs";
import { verifyBuildStamp, writeBuildStamp } from "../scripts/build-stamp.mjs";
import { ensureGeneratedDirectory, replaceGeneratedDirectory } from "../scripts/generated-directory.mjs";
import { packageReadme, prepareInstallPayload, stagedAppDirectory, writePackageIntegrity } from "../scripts/package-integrity.mjs";

async function verifySandboxedPreload(preloadPath) {
  const invocations = new Map();
  const events = new Map();
  const routes = ["snapshot", "request", "dockPreview", "dragStart", "dragEnd", "copy", "openArtifact"];
  const handlers = Object.fromEntries(routes.map((route) => [route, (...args) => [route, ...args]]));
  const failure = new Error("control rejected");
  handlers.request = async (method, params) => {
    if (method === "stop") throw failure;
    return ["request", method, params];
  };
  let action;
  const sender = { mainFrame: {}, isDestroyed: () => false };
  registerDesktopIpc({
    handle: (channel, fn) => invocations.set(channel, fn),
    on: (channel, fn) => events.set(channel, fn),
  }, { ...handlers, window: (value) => { action = value; } }, () => sender);
  let api;
  const renderer = new EventEmitter();
  const electronEvent = { sender, senderFrame: sender.mainFrame };
  runInNewContext(readFileSync(preloadPath, "utf8"), { require(module) {
    assert.equal(module, "electron");
    return {
      contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, "bridge"); api = value; } },
      ipcRenderer: Object.assign(renderer, {
        async invoke(channel, ...args) { return invocations.get(channel)(electronEvent, ...args); },
        send(channel, ...args) { events.get(channel)(electronEvent, ...args); },
      }),
    };
  } });
  assert.ok(Object.isFrozen(api));
  assert.deepEqual(Object.keys(api).sort(), [...routes, "window", "subscribe"].sort());
  assert.deepEqual(await api.snapshot(), ["snapshot"]);
  assert.deepEqual(await api.request("selected", { id: "fixture" }), ["request", "selected", { id: "fixture" }]);
  assert.deepEqual(await api.dockPreview(), ["dockPreview", true]);
  assert.deepEqual(await api.dockPreview(false), ["dockPreview", false]);
  assert.deepEqual(await api.dragStart(), ["dragStart"]);
  assert.deepEqual(await api.dragEnd("pointer-up"), ["dragEnd", "pointer-up"]);
  assert.deepEqual(await api.copy("fixture"), ["copy", "fixture"]);
  assert.deepEqual(await api.openArtifact("artifact-id", true), ["openArtifact", "artifact-id", true]);
  api.window("floater");
  assert.equal(action, "floater");
  await assert.rejects(api.request("stop", { collab_id: "test", epoch: 1 }), /control rejected/);
  await assert.rejects(api.dockPreview("false"), /INVALID_DESKTOP_ARGUMENT/);
  checkSubscriptions(api.subscribe, (value) => renderer.emit(desktopIpcChannels.update, electronEvent, value));
  assert.deepEqual(renderer.eventNames(), []);

  sender.mainFrame = {};
  await assert.rejects(api.snapshot(), /IPC_SENDER_REJECTED/);
  api.window("close");
  assert.equal(action, "floater");
  electronEvent.senderFrame = sender.mainFrame;
  assert.deepEqual(await api.snapshot(), ["snapshot"]);
}

test("desktop IPC retains the channel names used by existing applications and QA", () => {
  assert.deepEqual(desktopIpcChannels, {
    snapshot: "bridge:snapshot",
    request: "bridge:request",
    dockPreview: "bridge:dock-preview",
    dragStart: "bridge:drag-start",
    dragEnd: "bridge:drag-end",
    copy: "bridge:copy",
    openArtifact: "bridge:artifact",
    window: "bridge:window",
    update: "bridge:update",
  });
});

test("generated snapshots drop obsolete files and preserve the previous output on population failure", () => {
  const scratch = createTemporaryDirectory("ab-generated-");
  const root = scratch.path;
  const output = "dist/bridge";
  const target = join(root, output);
  try {
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "obsolete.mjs"), "previous");
    assert.throws(
      () =>
        replaceGeneratedDirectory(root, output, (next) => {
          writeFileSync(join(next, "partial.mjs"), "incomplete");
          throw new Error("population failed");
        }),
      /population failed/,
    );
    assert.deepEqual(readdirSync(join(root, "dist")), ["bridge"]);
    assert.equal(
      readFileSync(join(target, "obsolete.mjs"), "utf8"),
      "previous",
    );

    replaceGeneratedDirectory(root, output, (next) =>
      writeFileSync(join(next, "active.mjs"), "complete"),
    );
    assert.deepEqual(readdirSync(target), ["active.mjs"]);
    assert.equal(existsSync(join(target, "obsolete.mjs")), false);
    assert.deepEqual(readdirSync(join(root, "dist")), ["bridge"]);
  } finally {
    scratch.remove();
  }
});

function buildFixture(t) {
  const project = resolve(import.meta.dirname, "..");
  const output = join(project, "outputs");
  mkdirSync(output, { recursive: true });
  const scratch = createTemporaryDirectory("artifact-test-", { parent: output });
  t.after(scratch.remove);
  const root = scratch.path;
  const path = (file) => join(root, file);
  for (const entry of [
    "assets", "docs", "fixtures", "native", "scripts", "src", "package.json", "package-lock.json", "README.md",
  ]) cpSync(join(project, entry), path(entry), { recursive: true });

  function run(script, { importOnly = false, environment = {} } = {}) {
    const argv = importOnly
      ? ["--input-type=module", "--eval", `await import("./scripts/${script}.mjs")`]
      : [path(`scripts/${script}.mjs`)];
    return execFileSync(process.execPath, argv, {
      cwd: root,
      env: childEnvironment({ LOCALAPPDATA: root }, environment),
      windowsHide: true,
      stdio: "pipe",
      encoding: "utf8",
    });
  }
  return { root, path, run };
}

test("selecting a generated directory binds its parents even if the leaf survives", () => {
  const root = fixtureDirectory("ab-parent-swap-");
  const parent = join(root, "outputs");
  const selected = ensureGeneratedDirectory(root, "outputs/reports");
  selected.assertCurrent();
  renameSync(parent, parent + ".old");
  mkdirSync(parent);
  renameSync(join(parent + ".old", "reports"), selected.path);
  assert.throws(selected.assertCurrent, /Generated directory changed/);
  const current = ensureGeneratedDirectory(root, "outputs/reports", { create: false });
  current.assertCurrent();
});

test("loading the build command never starts compilation", (t) => {
  const { run, path } = buildFixture(t);
  assert.equal(run("build", { importOnly: true }), "");
  assert.equal(existsSync(path("dist")), false);
});

test("a build replaces the runtime descriptor without changing any other hard-linked file", (t) => {
  const { run, path } = buildFixture(t);
  mkdirSync(path("dist"));
  writeFileSync(path("keep.json"), "existing file");
  fs.linkSync(path("keep.json"), path("dist/runtime.json"));
  run("build");
  assert.equal(readFileSync(path("keep.json"), "utf8"), "existing file");
  assert.deepEqual(JSON.parse(readFileSync(path("dist/runtime.json"), "utf8")), { node: process.execPath });
});

test("importing the package command cannot inspect or replace a build", (t) => {
  const { path, run } = buildFixture(t);
  assert.equal(run("package", { importOnly: true, environment: { LOCALAPPDATA: undefined } }), "");
  assert.equal(existsSync(path("release")), false);
});

test("a missing guide or empty desktop file leaves the last installable package in place", (t) => {
  const { root, path, run } = buildFixture(t);
  run("build");
  run("package");
  const previous = directoryDigest(path(stagedAppDirectory));
  renameSync(path("README.md"), path("saved-guide"));
  assert.throws(() => run("package"), /README\.md|no usage guide/);
  assert.equal(directoryDigest(path(stagedAppDirectory)), previous);
  renameSync(path("saved-guide"), path("README.md"));

  for (const [directory, name] of [
    ["dist/ui", "app.css"], ["dist/ui", "app.js"], ["dist/ui", "index.html"], ["dist/desktop", "preload.cjs"],
  ]) {
    const file = path(join(directory, name));
    const original = readFileSync(file);
    const stamp = verifyBuildStamp(root);
    writeFileSync(file, "");
    // Simulate a reproducible but unusable build, with an honest checksum.
    writeBuildStamp(root, {
      ...stamp, output: { ...stamp.output, [directory]: directoryDigest(path(directory)) },
    });
    assert.throws(() => run("package"), /Desktop build missing/);
    assert.equal(directoryDigest(path(stagedAppDirectory)), previous);
    writeFileSync(file, original);
    writeBuildStamp(root, stamp);
  }
});

test("only the bundled recording and its actual references reach an install payload", (t) => {
  const { path, run } = buildFixture(t);
  const fixture = name => path("fixtures/" + name);
  const recording = fixture("ui-replay.jsonl");
  const events = readFileSync(recording, "utf8").trim().split("\n").map(line => JSON.parse(line));
  events.find(row => row.type === "handoff.generated").data.path = "C:\\old\\renamed.json";
  events.find(row => row.type === "command.completed").data.output_ref.path = "/old/output.txt";
  writeFileSync(recording, events.map(row => JSON.stringify(row)).join("\n") + "\n");
  renameSync(fixture("handoff.json"), fixture("renamed.json"));
  writeFileSync(fixture("output.txt"), "output");
  writeFileSync(fixture("ui-replay.jsonl.unfinished.tmp"), "not published");
  writeFileSync(fixture("other.jsonl"), "unrelated");
  mkdirSync(fixture("recordings"));
  writeFileSync(fixture("recordings/local.jsonl"), "local");

  run("build");
  run("package");
  const staging = path(stagedAppDirectory);
  const payload = prepareInstallPayload(staging, path("payload"));
  const expected = ["output.txt", "renamed.json", "ui-replay.jsonl", "审查说明.md"];
  assert.deepEqual(payload.files.filter(file => file.startsWith("fixtures/")), expected.map(name => "fixtures/" + name));
  for (const name of expected)
    assert.deepEqual(readFileSync(path("payload/fixtures/" + name)), readFileSync(fixture(name)));
  assert.equal(readFileSync(fixture("recordings/local.jsonl"), "utf8"), "local");

  const previous = directoryDigest(staging);
  writeFileSync(fixture("renamed.json"), "damaged");
  assert.throws(() => run("package"), /Invalid bundled replay/);
  assert.equal(directoryDigest(staging), previous);
});

test("packaging requires both rendered icons but permits an unprobed checkout", (t) => {
  const { path, run } = buildFixture(t);
  renameSync(path("assets/cli-capabilities.json"), path("saved-capabilities"));
  run("build");
  run("package");
  const staging = path(stagedAppDirectory);
  assert.equal(existsSync(join(staging, "assets/cli-capabilities.json")), false);
  const expected = directoryDigest(staging);
  for (const name of ["app-icon.png", "app-icon.ico"]) {
    const file = path("assets/" + name);
    const saved = path(name);
    renameSync(file, saved);
    for (const empty of [false, true]) {
      if (empty) writeFileSync(file, "");
      assert.throws(() => run("package"), /generate:icon/);
      assert.equal(directoryDigest(staging), expected);
    }
    renameSync(saved, file);
  }
});

test("a package without a usable version cannot be promoted", (t) => {
  const { path, run } = buildFixture(t);
  const file = path("package.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...manifest, version: " " }));
  run("build");
  assert.throws(() => run("package"), /staged package has no version/);
  assert.equal(existsSync(path(stagedAppDirectory)), false);
});

test("building and staging the application removes replaced outputs without deleting the local native cache", async (t) => {
  const { root, path, run } = buildFixture(t);
  const packageRoot = stagedAppDirectory;
  const oldDesktop = "dist/desktop/obsolete.mjs";
  const legacyBridge = "dist/bridge/obsolete.mjs";
  const oldPackage = `${packageRoot}/src/bridge/obsolete.mjs`;
  const oldHelper = "dist/native/jobhost-000000000000.exe";
  const governance = "docs/governance";
  const workLog = `${governance}/test-only-work-log.md`;
  const manifest = JSON.parse(readFileSync(path("package.json"), "utf8"));
  manifest.main = "dist/desktop/renamed-entry.mjs";
  renameSync(path("src/desktop/main.mjs"), path("src/desktop/renamed-entry.mjs"));
  writeFileSync(path("package.json"), JSON.stringify(manifest));
  mkdirSync(path(governance), { recursive: true });
  writeFileSync(path(workLog), "repository fixture");
  const stagingNames = [".cli-capabilities.pending", ".app-icon.png.pending", ".app-icon.ico.pending"];
  for (const name of stagingNames) writeFileSync(path("assets/" + name), "uncommitted");
  writeFileSync(path("assets/keep.pending"), "ordinary file");
  run("build");
  run("package");
  assert.ok(existsSync(path(`${packageRoot}/docs/mcp-contract.md`)));
  assert.ok(existsSync(path(`${packageRoot}/docs/event-schema.json`)));
  assert.equal(readFileSync(path(workLog), "utf8"), "repository fixture");
  assert.ok(!existsSync(path(`${packageRoot}/${governance}`)));
  for (const name of stagingNames) {
    assert.ok(!existsSync(path(packageRoot + "/assets/" + name)));
    assert.equal(readFileSync(path("assets/" + name), "utf8"), "uncommitted");
  }
  assert.equal(readFileSync(path(packageRoot + "/assets/keep.pending"), "utf8"), "ordinary file");
  const payload = prepareInstallPayload(path(packageRoot), path("install-payload"));
  assert.equal(payload.version, manifest.version);
  assert.ok(payload.files.includes(manifest.main));
  const installed = new Set(payload.files);
  assert.deepEqual(missingDocumentationLinks(path("install-payload"), packageReadme, (file) => installed.has(file)), []);
  const guide = readFileSync(path(join("install-payload", packageReadme)), "utf8");
  const source = "https://github.com/Lanthanums/AgentsBridge/blob/v" + manifest.version + "/";
  assert.ok(guide.includes("(" + source + "README.en.md)"));
  assert.ok(guide.includes("(" + source + "docs/governance/v5.md)"));
  assert.ok(guide.includes("(" + source + "integration/dsh/README.md)"));
  assert.ok(guide.includes("(docs/mcp-contract.md)"));
  assert.ok(!existsSync(path("dist/bridge")));
  assert.ok(!existsSync(path(`${packageRoot}/dist/bridge`)));
  assert.ok(!existsSync(path(`${packageRoot}/dist/desktop/preload.mjs`)));
  assert.ok(!existsSync(path(`${packageRoot}/dist/desktop/renderer-api.d.ts`)));
  assert.ok(Object.isFrozen(rendererBundle));
  assert.equal(desktopPreloadFile, "preload.cjs");
  const page = readFileSync(path(join(packageRoot, rendererBundle.directory, rendererBundle.page)), "utf8");
  for (const file of [rendererBundle.style, rendererBundle.script]) {
    assert.ok(page.includes('"' + file + '"'), file);
    assert.ok(payload.files.includes(rendererBundle.directory + "/" + file), file);
  }
  await verifySandboxedPreload(path(join(packageRoot, "dist/desktop", desktopPreloadFile)));
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    assert.equal(await import("#bridge/version.mjs"), await import("./src/bridge/version.mjs"));
    await import("./dist/desktop/window-profile.mjs");
  `], { cwd: path(packageRoot), windowsHide: true });
  const mcp = (app) => execFileSync(process.execPath, [join(app, "src/bridge/mcp.mjs")], {
    cwd: app,
    env: { ...process.env, AGENTSBRIDGE_URL: "http://127.0.0.1:1", AGENTSBRIDGE_TOKEN: "fixture" },
    input: ["initialize", "tools/list"].map((method, id) => JSON.stringify({ jsonrpc: "2.0", id, method })).join("\n") + "\n",
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  }).trim().split("\n").map((line) => JSON.parse(line));
  const [identity, tools] = mcp(path(packageRoot));
  assert.equal(identity.result.serverInfo.name, "agentsbridge-mesh");
  assert.ok(tools.result.tools.some(({ name }) => name === "mesh_send"));
  assert.deepEqual([identity, tools], mcp(root));

  writeFileSync(path(oldDesktop), "export {};");
  mkdirSync(path("dist/bridge"), { recursive: true });
  writeFileSync(path(legacyBridge), "old worktree copy");
  writeFileSync(path(oldPackage), "export {};");
  mkdirSync(path(`${packageRoot}/${governance}`), { recursive: true });
  writeFileSync(path(`${packageRoot}/${workLog}`), "old copy");
  mkdirSync(path("dist/native"), { recursive: true });
  writeFileSync(path(oldHelper), "cached");
  assert.throws(() => run("package"), /Build differs from source/);
  assert.ok(existsSync(path(oldPackage)));

  run("build");
  run("package");
  assert.ok(!existsSync(path(oldDesktop)));
  assert.equal(readFileSync(path(legacyBridge), "utf8"), "old worktree copy");
  assert.ok(!existsSync(path(oldPackage)));
  assert.ok(!existsSync(path(`${packageRoot}/dist/bridge`)));
  assert.ok(!existsSync(path(`${packageRoot}/${oldDesktop}`)));
  assert.ok(!existsSync(path(`${packageRoot}/${governance}`)));
  assert.ok(existsSync(path(oldHelper)));
  assert.ok(!existsSync(path(`${packageRoot}/${oldHelper}`)));
  const renderer = path("src/ui/main.tsx");
  const previousRenderer = readFileSync(renderer);
  writeFileSync(renderer, 'document.title = "changed";');
  assert.throws(() => run("package"), /Build differs from source/);
  writeFileSync(renderer, previousRenderer);
  const previousPreload = readFileSync(path("dist/desktop/preload.cjs"));
  appendFileSync(path("src/desktop/preload.mjs"), `
import { readFileSync } from "node:fs";
globalThis.fixtureDependency = readFileSync;
`);
  assert.throws(() => run("build"), /Sandboxed desktop preload cannot load node:fs/);
  assert.deepEqual(readFileSync(path("dist/desktop/preload.cjs")), previousPreload);
});

test("replacing a build transaction cannot publish its contents or remove the replacement", () => {
  const root = fixtureDirectory("ab-build-swap-");
  const target = join(root, "dist");
  mkdirSync(target);
  writeFileSync(join(target, "current"), "current");
  let marker;
  assert.throws(() => replaceGeneratedDirectory(root, "dist", (next) => {
    const work = dirname(next);
    renameSync(work, join(root, "moved"));
    mkdirSync(next, { recursive: true });
    marker = join(work, "other");
    writeFileSync(marker, "preserve");
    writeFileSync(join(next, "different"), "unexpected");
  }), /INVALID_TEMPORARY_DIRECTORY/);
  assert.deepEqual(readdirSync(target), ["current"]);
  assert.equal(readFileSync(marker, "utf8"), "preserve");
});

test("a missing candidate leaves the last working build untouched and retires the transaction", () => {
  const root = fixtureDirectory("ab-build-rollback-");
  const target = join(root, "dist");
  mkdirSync(target);
  writeFileSync(join(target, "current"), "current");
  assert.throws(() => replaceGeneratedDirectory(root, "dist", (next) => {
    renameSync(next, join(root, "unavailable"));
  }), { code: "ENOENT" });
  assert.deepEqual(readdirSync(root).sort(), ["dist", "unavailable"]);
  assert.equal(readFileSync(join(target, "current"), "utf8"), "current");
});

test("unrecoverable publication retains the previous build and both errors", (t) => {
  const root = fixtureDirectory("ab-build-recovery-");
  const target = join(root, "dist");
  mkdirSync(target);
  writeFileSync(join(target, "current"), "recoverable");
  const failure = new Error("publish");
  const rollback = new Error("rollback");
  const rename = fs.renameSync;
  let previous;
  mockBuiltin(t, fs, "renameSync", (source, destination) => {
    if (destination === target) throw source === previous ? rollback : failure;
    if (source === target) previous = destination;
    return rename(source, destination);
  });
  assert.throws(() => replaceGeneratedDirectory(root, "dist", () => {}), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [failure, rollback]);
    assert.ok(error.message.includes(previous));
    return true;
  });
  assert.equal(readFileSync(join(previous, "current"), "utf8"), "recoverable");
});

test("a linked parent cannot create even an intermediate output outside the workspace", () => {
  const outer = fixtureDirectory("ab-build-parent-");
  const root = join(outer, "workspace");
  const outside = join(outer, "external");
  mkdirSync(root);
  mkdirSync(outside);
  fs.symlinkSync(outside, join(root, "dist"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => replaceGeneratedDirectory(root, "dist/cache/app", () => assert.fail("unexpected write")),
    /Output parent escapes the workspace/);
  assert.deepEqual(readdirSync(outside), []);
  for (const path of [".", "..", "../external/target", outside])
    assert.throws(() => replaceGeneratedDirectory(root, path, () => {}), /Output escapes the workspace/);
  assert.equal(replaceGeneratedDirectory(root, "..generated/app", () => "digest"), "digest");
});

test("a populated candidate cannot be replaced by another directory, file or link", () => {
  for (const type of ["directory", "file", "link"]) {
    const root = fixtureDirectory("ab-build-candidate-");
    const target = join(root, "dist");
    mkdirSync(target);
    writeFileSync(join(target, "current"), "keep");
    const other = join(root, "other");
    mkdirSync(other);
    writeFileSync(join(other, "original"), "private");
    let replacement;
    assert.throws(() => replaceGeneratedDirectory(root, "dist", (next) => {
      renameSync(next, join(root, "original-candidate"));
      if (type === "directory") mkdirSync(next);
      if (type === "link") fs.symlinkSync(other, next, process.platform === "win32" ? "junction" : "dir");
      replacement = type === "file" ? next : join(next, "other");
      writeFileSync(replacement, "different owner");
    }), /INVALID_TEMPORARY_DIRECTORY/);
    assert.equal(readFileSync(join(target, "current"), "utf8"), "keep");
    assert.equal(readFileSync(join(other, "original"), "utf8"), "private");
    assert.equal(readFileSync(replacement, "utf8"), "different owner");
  }
});

test("a publisher cannot replace a newer output that arrived while it was preparing", () => {
  const root = fixtureDirectory("ab-build-competitor-");
  for (const present of [true, false]) {
    const path = present ? "cached" : "fresh";
    const target = join(root, path);
    if (present) mkdirSync(target);
    assert.throws(() => replaceGeneratedDirectory(root, path, (next) => {
      writeFileSync(join(next, "old"), "older build");
      replaceGeneratedDirectory(root, path, (other) => {
        writeFileSync(join(other, "new"), "newer build");
      });
    }), /Generated directory changed/);
    assert.equal(readFileSync(join(target, "new"), "utf8"), "newer build");
  }
});

test("an operation failure survives loss of its temporary directory and still preserves the previous build", () => {
  const root = fixtureDirectory("ab-build-both-errors-");
  mkdirSync(join(root, "dist"));
  const expected = new Error("failed during generation");
  assert.throws(() => replaceGeneratedDirectory(root, "dist", (next) => {
    renameSync(dirname(next), join(root, "moved"));
    throw expected;
  }), (error) => error === expected);
  assert.deepEqual(readdirSync(root).sort(), ["dist", "moved"]);
});

test("an asynchronous producer cannot publish a partial directory", () => {
  const root = fixtureDirectory("ab-build-async-");
  const target = join(root, "dist");
  mkdirSync(target);
  writeFileSync(join(target, "current"), "complete");
  for (const produce of [async () => {}, () => Promise.resolve("later"), () => ({ then() {} })]) {
    assert.throws(() => replaceGeneratedDirectory(root, "dist", produce), /must be synchronous/);
    assert.deepEqual(readdirSync(target), ["current"]);
  }
});

test("asynchronous content checks cannot approve a directory replacement", () => {
  const root = fixtureDirectory("ab-check-async-");
  const target = join(root, "dist");
  mkdirSync(target);
  writeFileSync(join(target, "current"), "complete");
  for (const check of [async () => {}, () => Promise.resolve(), () => ({ then() {} })]) {
    assert.throws(() => replaceGeneratedDirectory(root, "dist", () => {}, check), /must be synchronous/);
    assert.deepEqual(readdirSync(target), ["current"]);
  }
});

test("a package changed while moving the old directory aside restores the old version", t => {
  const root = fixtureDirectory("ab-package-restore-");
  const target = join(root, "app");
  mkdirSync(target);
  writeFileSync(join(target, "current"), "complete");
  const rename = fs.renameSync;
  let file;
  mockBuiltin(t, fs, "renameSync", (source, destination) => {
    rename(source, destination);
    if (source === target) writeFileSync(file, "modified");
  });
  assert.throws(() => replaceGeneratedDirectory(root, "app", next => {
    const stage = createArtifactStage(next);
    file = join(next, "dist/app.js");
    stage.write("dist/app.js", "original");
    return writePackageIntegrity(stage);
  }, check => check()), /Staged package changed/);
  assert.deepEqual(readdirSync(root), ["app"]);
  assert.equal(readFileSync(join(target, "current"), "utf8"), "complete");
});

test("a failed final rename restores the previous directory after it was moved aside", (t) => {
  const root = fixtureDirectory("ab-final-rename-");
  const target = join(root, "dist");
  mkdirSync(target);
  writeFileSync(join(target, "current"), "complete");
  const failure = new Error("cannot publish");
  const rename = fs.renameSync;
  let previous;
  let restored = false;
  mockBuiltin(t, fs, "renameSync", (source, destination) => {
    if (source === target) previous = destination;
    if (destination === target) {
      assert.equal(existsSync(target), false);
      if (source !== previous) throw failure;
      restored = true;
    }
    return rename(source, destination);
  });
  assert.throws(() => replaceGeneratedDirectory(root, "dist", () => {}), (error) => error === failure);
  assert.equal(restored, true);
  assert.deepEqual(readdirSync(root), ["dist"]);
  assert.equal(readFileSync(join(target, "current"), "utf8"), "complete");
});

test("a generated parent cannot redirect a build into a different folder of the same project", () => {
  const root = fixtureDirectory("ab-parent-alias-");
  const other = join(root, "src");
  mkdirSync(other);
  fs.symlinkSync(other, join(root, "dist"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => replaceGeneratedDirectory(root, "dist/native", () => {}), /generated directory/);
  assert.deepEqual(readdirSync(other), []);
});

for (const stage of ["temporary", "candidate", "contents", "rollback", "cleanup", "write"]) {
  test("a delayed directory replacement checks the source before " + stage, (t) => {
    const root = fixtureDirectory("ab-directory-retry-");
    const target = join(root, "dist"), moved = join(root, "moved");
    mkdirSync(target);
    writeFileSync(join(target, "old"), "release");
    const rename = fs.renameSync;
    const busy = Object.assign(new Error("busy"), { code: "EPERM", syscall: stage === "write" ? "write" : "rename" });
    const failed = new Error("build failed");
    let previous, candidate, changed, calls = 0;
    function replace(path) {
      changed = path;
      rename(path, moved);
      mkdirSync(path);
      writeFileSync(join(path, "unrelated"), "different owner");
    }
    mockBuiltin(t, fs, "renameSync", (source, destination) => {
      if (source === target) previous = destination;
      if (destination === target) {
        calls++;
        if (stage === "rollback" && source === candidate) throw failed;
        if (stage === "rollback" && !changed) replace(previous);
        if (stage === "candidate" && !changed) replace(candidate);
        if (stage === "contents" && calls === 1) writeFileSync(join(candidate, "new"), "other");
        if (stage === "cleanup") {
          rename(source, destination);
          replace(previous);
          return;
        }
        if (calls === 1 || (stage === "rollback" && calls === 2)) throw busy;
      }
      return rename(source, destination);
    });
    const run = () => replaceGeneratedDirectory(root, "dist", (next) => {
      candidate = next;
      writeFileSync(join(next, "new"), "build");
      return directoryDigest(next);
    }, digest => {
      if (directoryDigest(candidate) !== digest) throw failed;
    });
    if (stage === "temporary" && process.platform === "win32") run();
    else if (stage === "contents" && process.platform === "win32") assert.throws(run, error => error === failed);
    else if (stage === "cleanup") assert.throws(run, /Generated directory changed/);
    else if (stage === "rollback") assert.throws(run, error => error instanceof AggregateError && error.errors[0] === failed);
    else assert.throws(run, error => error === busy || error.message === "INVALID_TEMPORARY_DIRECTORY");
    restoreBuiltins(t);
    if ((stage === "temporary" && process.platform === "win32") || stage === "cleanup")
      assert.equal(readFileSync(join(target, "new"), "utf8"), "build");
    else if (stage !== "rollback") assert.equal(readFileSync(join(target, "old"), "utf8"), "release");
    if (stage === "rollback" || stage === "cleanup")
      assert.equal(readFileSync(join(moved, "old"), "utf8"), "release");
    if (changed) assert.equal(readFileSync(join(changed, "unrelated"), "utf8"), "different owner");
    assert.equal(calls, stage === "cleanup" ? 1 : 2);
  });
}
