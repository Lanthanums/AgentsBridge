import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  loadDesktopQaAcpAdapter,
  loadDesktopQaBridgeModule,
  loadDesktopQaFixtureEvent,
  resolveDesktopQaTarget,
  verifyDesktopQaBridge,
  verifyDesktopQaWindow,
} from "../scripts/desktop-qa-target.mjs";

function targets(t, { createDevelopmentExecutable = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), "ab QA targets "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "worktree");
  const staged = join(home, "staged app");
  const install = join(home, "Programs", "AgentsBridge");
  const installed = join(install, "resources", "app");
  for (const app of [root, staged, installed]) {
    mkdirSync(join(app, "dist", "ui"), { recursive: true });
    writeFileSync(join(app, "dist", "ui", "index.html"), "");
    writeFileSync(join(app, "package.json"), JSON.stringify({
      version: app === installed ? "2.0.0" : "2.1.0",
      ...(app === root && { devDependencies: { electron: "42.11.18" } }),
      ...(app === staged && { imports: { "#bridge/*": "./src/bridge/*" } }),
    }));
  }
  const executable = join(install, "AgentsBridge.exe");
  const alternateExecutable = join(install, "alternate.exe");
  const sharedDist = join(home, "shared electron");
  const sharedExecutable = join(sharedDist, "electron.exe");
  const localDist = join(root, "node_modules", "electron", "dist");
  const developmentExecutable = join(localDist, "electron.exe");
  writeFileSync(executable, "");
  writeFileSync(alternateExecutable, "");
  mkdirSync(sharedDist);
  writeFileSync(sharedExecutable, "");
  if (createDevelopmentExecutable) {
    mkdirSync(localDist, { recursive: true });
    writeFileSync(developmentExecutable, "");
  }
  for (const app of [root, staged])
    writeFileSync(join(app, "dist", "runtime.json"), JSON.stringify({ electron: executable }));
  return {
    home, root, staged, installed, executable, alternateExecutable, developmentExecutable, sharedDist, sharedExecutable,
    resolve: (args, developmentElectronDist = "", outputOptions = {}) => resolveDesktopQaTarget({
      args, root, localAppData: home, developmentElectronDist, ...outputOptions,
    }),
  };
}

function rendererURL(root) {
  return pathToFileURL(join(root, "dist", "ui", "index.html")).href;
}

function verify(target, executable, actual = {}, pageUrl = rendererURL(target.appPath), observed) {
  return verifyDesktopQaWindow(target, {
    evaluate: async () => ({
      path: target.appPath,
      version: target.appVersion,
      electron: target.expectedElectron ?? "42.2.0",
      executable,
      ...actual,
    }),
  }, { url: () => pageUrl }, observed);
}

test("desktop QA resolves development, staged and installed launch contracts", (t) => {
  const f = targets(t);
  const development = f.resolve([]);
  assert.equal(development.mode, "development");
  assert.equal(development.executablePath, realpathSync(f.developmentExecutable));
  assert.deepEqual(development.launchPrefix, [realpathSync(f.root)]);
  assert.equal(development.bridgePath, join(realpathSync(f.root), "src", "bridge"));

  const staged = f.resolve(["--app", f.staged]);
  assert.equal(staged.mode, "staged");
  assert.equal(staged.executablePath, development.executablePath);
  assert.equal(staged.report.executable, staged.executablePath);
  assert.equal(staged.report.expected_electron_version, "42.11.18");
  assert.deepEqual(staged.launchPrefix, [realpathSync(f.staged)]);
  assert.equal(staged.expectedElectron, development.expectedElectron);
  assert.equal(staged.bridgePath, join(realpathSync(f.staged), "src", "bridge"));

  const installed = f.resolve(["--installed"]);
  assert.equal(installed.mode, "installed");
  assert.equal(installed.appPath, realpathSync(f.installed));
  assert.equal(installed.executablePath, realpathSync(f.executable));
  assert.equal(installed.expectedElectron, null);
  assert.deepEqual(installed.launchPrefix, []);
  assert.equal(installed.bridgePath, join(realpathSync(f.installed), "dist", "bridge"));
  writeFileSync(join(f.installed, "package.json"), '{"version":"2.0.0","imports":{"#bridge/*":"./src/bridge/*"}}');
  assert.equal(f.resolve(["--installed"]).bridgePath, join(realpathSync(f.installed), "src", "bridge"));
  assert.equal(f.resolve(["--installed", f.alternateExecutable]).executablePath, realpathSync(f.alternateExecutable));
});

test("development and staged QA honor a shared runtime and require the selected binary", (t) => {
  const f = targets(t, { createDevelopmentExecutable: false });
  for (const args of [[], ["--app", f.staged]]) {
    assert.throws(() => f.resolve(args), { code: "ENOENT" });
    assert.equal(f.resolve(args, f.sharedDist).executablePath, realpathSync(f.sharedExecutable));
    assert.throws(() => f.resolve(args, join(f.home, "missing")), { code: "ENOENT" });
  }
  assert.equal(f.resolve(["--installed"], f.sharedDist).executablePath, realpathSync(f.executable));
});

test("desktop QA loads the adapter and fixture envelope from the selected bridge", async (t) => {
  const f = targets(t);
  const legacy = f.resolve(["--installed"]);
  writeFileSync(join(f.installed, "package.json"), '{"version":"2.0.0","imports":{"#bridge/*":"./src/bridge/*"}}');
  for (const [target, marker] of [
    [f.resolve([]), "development"],
    [f.resolve(["--app", f.staged]), "staged"],
    [f.resolve(["--installed"]), "installed"],
  ]) {
    mkdirSync(join(target.bridgePath, "adapters"), { recursive: true });
    writeFileSync(join(target.bridgePath, "adapters", "acp.mjs"),
      `export class AcpAdapter { kind = ${JSON.stringify(marker)}; }`);
    writeFileSync(join(target.bridgePath, "event-envelope.mjs"),
      `export const createEvent = () => ${JSON.stringify(marker)};`);
    const Adapter = await loadDesktopQaAcpAdapter(target);
    assert.equal(new Adapter().kind, marker);
    assert.equal((await loadDesktopQaFixtureEvent(target))(), marker);
  }

  mkdirSync(join(legacy.bridgePath, "adapters"), { recursive: true });
  writeFileSync(join(legacy.bridgePath, "adapters", "base.mjs"), 'export class AcpAdapter { kind = "legacy"; }');
  const LegacyAdapter = await loadDesktopQaAcpAdapter(legacy);
  assert.equal(new LegacyAdapter().kind, "legacy");
  const createEvent = await loadDesktopQaFixtureEvent(legacy);
  assert.equal(createEvent({ type: "collaboration.started" }).schema_version, 2);
});

test("desktop QA surfaces missing staged modules and broken installed modules", async (t) => {
  const f = targets(t);
  const staged = f.resolve(["--app", f.staged]);
  const installed = f.resolve(["--installed"]);
  for (const target of [staged, installed]) {
    mkdirSync(join(target.bridgePath, "adapters"), { recursive: true });
    writeFileSync(join(target.bridgePath, "adapters", "base.mjs"), "export class AcpAdapter {}");
  }
  await assert.rejects(loadDesktopQaAcpAdapter(staged), { code: "ENOENT" });
  await assert.rejects(loadDesktopQaFixtureEvent(staged), { code: "ENOENT" });

  writeFileSync(join(installed.bridgePath, "adapters", "acp.mjs"), 'import "./missing.mjs";');
  writeFileSync(join(installed.bridgePath, "event-envelope.mjs"), 'import "./missing.mjs";');
  await assert.rejects(loadDesktopQaAcpAdapter(installed), { code: "ERR_MODULE_NOT_FOUND" });
  await assert.rejects(loadDesktopQaFixtureEvent(installed), { code: "ERR_MODULE_NOT_FOUND" });

  writeFileSync(join(f.installed, "package.json"), '{"version":"2.0.0","imports":{"#bridge/*":"./src/bridge/*"}}');
  const currentInstall = f.resolve(["--installed"]);
  mkdirSync(join(currentInstall.bridgePath, "adapters"), { recursive: true });
  writeFileSync(join(currentInstall.bridgePath, "adapters", "base.mjs"), "export class AcpAdapter {}");
  await assert.rejects(loadDesktopQaAcpAdapter(currentInstall), { code: "ENOENT" });
  await assert.rejects(loadDesktopQaFixtureEvent(currentInstall), { code: "ENOENT" });
});

test("desktop QA rejects a bridge module that resolves outside the selected app", async (t) => {
  const f = targets(t);
  const development = f.resolve([]);
  const staged = f.resolve(["--app", f.staged]);
  const sourceAdapters = join(development.bridgePath, "adapters");
  mkdirSync(sourceAdapters, { recursive: true });
  writeFileSync(join(sourceAdapters, "acp.mjs"), "export class AcpAdapter {}");
  mkdirSync(staged.bridgePath, { recursive: true });
  symlinkSync(sourceAdapters, join(staged.bridgePath, "adapters"), "junction");
  await assert.rejects(loadDesktopQaBridgeModule(staged, "adapters/acp.mjs"), /escaped the selected app/);
});

test("live startup QA rejects a launcher from a legacy layout before setup", (t) => {
  const f = targets(t);
  const options = { outputName: "ui-live", requireTargetLauncher: true };
  assert.equal(f.resolve(["--app", f.staged], "", options).mode, "staged");
  assert.throws(() => f.resolve(["--installed"], "", options), /no target-aware desktop launcher/);
  const report = JSON.parse(readFileSync(join(f.root, "outputs", "ui-live-installed", "report.json"), "utf8"));
  assert.equal(report.ok, false);
  assert.equal(report.executable, f.executable);
  assert.match(report.error, /no target-aware desktop launcher/);
  assert.equal(f.resolve(["--installed"]).mode, "installed");

  writeFileSync(join(f.installed, "package.json"), '{"version":"2.0.0","imports":{"#bridge/*":"./src/bridge/*"}}');
  assert.equal(f.resolve(["--installed"], "", options).mode, "installed");
});

test("a wrong or missing QA target cannot fall back to the development build", (t) => {
  const f = targets(t);
  for (const args of [["--app"], ["--typographical-error"], ["--installed", "--app"], ["--app", f.staged, "extra"]])
    assert.throws(() => f.resolve(args), /Usage:/);
  assert.throws(() => f.resolve(["--app", join(f.home, "missing")]), { code: "ENOENT" });
  assert.throws(() => f.resolve(["--installed", f.home]), /Expected an Electron executable/);
});

test("failure to resolve a selected desktop runtime replaces the previous result", (t) => {
  const f = targets(t, { createDevelopmentExecutable: false });
  const outputOptions = { outputName: "ui-qa", installedOutputName: "installed-ui-qa" };
  const output = join(f.root, "outputs", "ui-qa-staged");
  mkdirSync(output, { recursive: true });
  const reportPath = join(output, "report.json");
  writeFileSync(reportPath, '{"ok":true}');
  assert.throws(() => f.resolve(["--app", f.staged], "", outputOptions), { code: "ENOENT" });
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.equal(report.ok, false);
  assert.equal(report.target_mode, "staged");
  assert.equal(report.app, f.staged);
  assert.equal(report.executable, f.developmentExecutable);
  assert.match(report.error, /ENOENT/);
  assert.equal(f.resolve(["--installed"], "", outputOptions).output,
    join(f.root, "outputs", "installed-ui-qa"));

  writeFileSync(join(f.root, "outputs", "blocked-staged"), "");
  const diagnostic = t.mock.method(console, "error", () => {});
  assert.throws(() => f.resolve(["--app", f.staged], "", { outputName: "blocked" }), { code: "ENOENT" });
  assert.equal(diagnostic.mock.calls[0].arguments[0], "Desktop QA report write failed");
});

test("selecting a desktop target invalidates an earlier success before suite setup", (t) => {
  const f = targets(t);
  const outputName = "paging-ui";
  const output = join(f.root, "outputs", "paging-ui-staged");
  mkdirSync(output, { recursive: true });
  const reportPath = join(output, "report.json");
  writeFileSync(reportPath, JSON.stringify({ ok: true, app: f.root, checks: ["old build"] }));

  const target = f.resolve(["--app", f.staged], "", { outputName });
  assert.deepEqual(JSON.parse(readFileSync(reportPath, "utf8")), { ok: false, ...target.report });
  assert.equal(target.report.app, realpathSync(f.staged));
});

test("desktop QA confirms the live bridge belongs to the selected app build", async (t) => {
  const f = targets(t);
  const development = f.resolve([]);
  const staged = f.resolve(["--app", f.staged]);
  const incomplete = f.resolve(["--installed"]);
  for (const [target, fingerprint] of [
    [development, "development-build"],
    [staged, "staged-build"],
    [incomplete, undefined],
  ]) {
    mkdirSync(target.bridgePath, { recursive: true });
    writeFileSync(
      join(target.bridgePath, "version.mjs"),
      `export function sourceVersion() { return ${JSON.stringify(fingerprint)}; }`,
    );
  }
  assert.equal(development.appVersion, staged.appVersion);
  let build = "development-build";
  const bridge = createServer((request, response) => {
    request.resume();
    response.end(JSON.stringify({ result: { build_id: build } }));
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => bridge.close(resolve)));
  await once(bridge, "listening");
  const descriptor = { url: `http://127.0.0.1:${bridge.address().port}`, token: "fixture" };
  const observed = {};
  await assert.rejects(verifyDesktopQaBridge(staged, descriptor, observed), /different build/);
  assert.deepEqual(observed, {
    bridge_build_id: "staged-build", running_bridge_build_id: "development-build",
  });
  build = "staged-build";
  await verifyDesktopQaBridge(staged, descriptor, observed);
  assert.equal(observed.running_bridge_build_id, observed.bridge_build_id);
  build = undefined;
  await assert.rejects(verifyDesktopQaBridge(incomplete, descriptor, {}), /selected application bridge has no build ID/);
  await assert.rejects(verifyDesktopQaBridge(staged, descriptor, {}), /running fixture bridge has no build ID/);
});

test("desktop QA rejects an incorrect application, version, renderer or runtime before input", async (t) => {
  const f = targets(t);
  const staged = f.resolve(["--app", f.staged]);
  const result = await verify(staged, f.developmentExecutable);
  assert.equal(result.electron_version, "42.11.18");
  assert.equal(result.renderer, rendererURL(f.staged));
  await assert.rejects(verify(staged, f.developmentExecutable, { path: f.root }), /different application/);
  await assert.rejects(verify(staged, f.developmentExecutable, { version: "2.0.0" }), /different application version/);
  await assert.rejects(verify(staged, f.sharedExecutable), /different executable/);
  const observed = {};
  await assert.rejects(
    verify(staged, f.developmentExecutable, { electron: "42.2.0" }, rendererURL(f.staged), observed),
    /Unexpected verification Electron runtime/,
  );
  assert.equal(observed.electron_version, "42.2.0");
  assert.equal(observed.loaded_app, staged.appPath);
  await assert.rejects(verify(staged, f.developmentExecutable, {}, rendererURL(f.root)), /renderer from a different application/);

  const installed = f.resolve(["--installed"]);
  assert.equal((await verify(installed, f.executable)).electron_version, "42.2.0");
  await assert.rejects(verify(installed, f.alternateExecutable), /different executable/);
});
