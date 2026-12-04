import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { desktopIpcChannels, registerDesktopIpc } from "../src/desktop/ipc-contract.mjs";
import { replaceGeneratedDirectory } from "../scripts/generated-directory.mjs";
import { prepareInstallPayload, stagedAppDirectory } from "../scripts/package-integrity.mjs";

function verifySandboxedPreload(preloadPath) {
  const invocations = new Map();
  const events = new Map();
  const routes = ["snapshot", "request", "dockPreview", "dragStart", "dragEnd", "copy", "openArtifact"];
  const handlers = Object.fromEntries(routes.map((route) => [route, (...args) => [route, ...args]]));
  let action;
  registerDesktopIpc({
    handle: (channel, fn) => invocations.set(channel, fn),
    on: (channel, fn) => events.set(channel, fn),
  }, { ...handlers, window: (value) => { action = value; } });
  let api, listener;
  const electronEvent = { sender: "must stay outside the renderer API" };
  runInNewContext(readFileSync(preloadPath, "utf8"), { require(module) {
    assert.equal(module, "electron");
    return {
      contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, "bridge"); api = value; } },
      ipcRenderer: {
        invoke: (channel, ...args) => invocations.get(channel)(electronEvent, ...args),
        send: (channel, ...args) => { events.get(channel)(electronEvent, ...args); },
        on(channel, callback) { assert.equal(channel, desktopIpcChannels.update); listener = callback; },
        removeListener(channel, callback) {
          assert.equal(channel, desktopIpcChannels.update);
          assert.equal(callback, listener);
          listener = null;
        },
      },
    };
  } });
  assert.ok(Object.isFrozen(api));
  assert.deepEqual(Object.keys(api).sort(), [...routes, "window", "subscribe"].sort());
  assert.deepEqual(api.snapshot(), ["snapshot"]);
  assert.deepEqual(api.request("selected", { id: "fixture" }), ["request", "selected", { id: "fixture" }]);
  assert.deepEqual(api.dockPreview(), ["dockPreview", true]);
  assert.deepEqual(api.dockPreview(false), ["dockPreview", false]);
  assert.deepEqual(api.dragStart(), ["dragStart"]);
  assert.deepEqual(api.dragEnd("pointer-up"), ["dragEnd", "pointer-up"]);
  assert.deepEqual(api.copy("fixture"), ["copy", "fixture"]);
  assert.deepEqual(api.openArtifact("artifact-id", true), ["openArtifact", "artifact-id", true]);
  api.window("floater");
  assert.equal(action, "floater");
  let update;
  const unsubscribe = api.subscribe((...args) => { update = args; });
  listener(electronEvent, { type: "bootstrap" });
  assert.deepEqual(update, [{ type: "bootstrap" }]);
  unsubscribe();
  assert.equal(listener, null);
}

test("desktop IPC rejects incomplete handlers before registering any channel", () => {
  const fail = () => assert.fail("no registration expected");
  assert.throws(() => registerDesktopIpc({ handle: fail, on: fail }, { window() {} }), /match the channel contract/);
});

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
  const root = mkdtempSync(join(tmpdir(), "ab-generated-"));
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
    rmSync(root, { recursive: true, force: true });
  }
});

test("building and staging the application removes replaced outputs without deleting the local native cache", () => {
  const project = resolve(import.meta.dirname, "..");
  const output = join(project, "outputs");
  mkdirSync(output, { recursive: true });
  const root = mkdtempSync(join(output, "artifact-test-"));
  const path = (file) => join(root, file);
  const run = (script) =>
    execFileSync(process.execPath, [path(`scripts/${script}.mjs`)], {
      cwd: root,
      env: { ...process.env, LOCALAPPDATA: process.env.LOCALAPPDATA || root },
      windowsHide: true,
      stdio: "pipe",
    });
  const packageRoot = stagedAppDirectory;
  const oldDesktop = "dist/desktop/obsolete.mjs";
  const legacyBridge = "dist/bridge/obsolete.mjs";
  const oldPackage = `${packageRoot}/src/bridge/obsolete.mjs`;
  const oldHelper = "dist/native/jobhost-000000000000.exe";
  const governance = "docs/governance";
  const workLog = `${governance}/test-only-work-log.md`;
  try {
    for (const entry of [
      "assets",
      "docs",
      "fixtures",
      "native",
      "scripts",
      "src",
      "package.json",
      "package-lock.json",
      "README.md",
    ])
      cpSync(join(project, entry), path(entry), { recursive: true });
    const manifest = JSON.parse(readFileSync(path("package.json"), "utf8"));
    manifest.main = "dist/desktop/renamed-entry.mjs";
    renameSync(path("src/desktop/main.mjs"), path("src/desktop/renamed-entry.mjs"));
    writeFileSync(path("package.json"), JSON.stringify(manifest));
    mkdirSync(path(governance), { recursive: true });
    writeFileSync(path(workLog), "repository fixture");
    run("build");
    run("package");
    assert.ok(existsSync(path(`${packageRoot}/docs/mcp-contract.md`)));
    assert.ok(existsSync(path(`${packageRoot}/docs/event-schema.json`)));
    assert.equal(readFileSync(path(workLog), "utf8"), "repository fixture");
    assert.ok(!existsSync(path(`${packageRoot}/${governance}`)));
    const payload = prepareInstallPayload(path(packageRoot), path("install-payload"));
    assert.equal(payload.version, manifest.version);
    assert.ok(payload.files.includes(manifest.main));
    assert.ok(!existsSync(path("dist/bridge")));
    assert.ok(!existsSync(path(`${packageRoot}/dist/bridge`)));
    assert.ok(!existsSync(path(`${packageRoot}/dist/desktop/preload.mjs`)));
    verifySandboxedPreload(path(`${packageRoot}/dist/desktop/preload.cjs`));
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
