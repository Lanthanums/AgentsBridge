import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { _electron } from "playwright";
import { collectDesktopQaDiagnostics, completeDesktopQaReport } from "../scripts/desktop-qa-report.mjs";
import { verifyPaging } from "../scripts/verify-paging-ui.mjs";
import { withProbeEnvironment } from "../scripts/verification-run.mjs";
import { contentSha256 } from "../src/bridge/content-digest.mjs";
import { verifyUi } from "../scripts/verify-ui.mjs";
import { createTemporaryDirectory } from "../scripts/temporary-directory.mjs";
import { launchDesktopReplay, verifyDesktopReplay } from "../scripts/desktop-qa-replay.mjs";
import { writeFixtureEvents } from "../scripts/fixture-events.mjs";
import { cpSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { fixtureHttpUrl } from "./fixtures/http.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { fixtureTempDirectory } from "./fixtures/environment.mjs";
import {
  loadDesktopQaAcpAdapter,
  loadDesktopQaBridgeFunction,
  loadDesktopQaFixtureEvent,
  withDesktopQaTarget,
  verifyDesktopQaBridge,
  verifyDesktopQaWindow,
} from "../scripts/desktop-qa-target.mjs";

function targets({ createDevelopmentExecutable = true } = {}) {
  const home = fixtureDirectory("ab QA targets ");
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
    run: (args, options, run) => withDesktopQaTarget({
      args, root, localAppData: home, developmentElectronDist: "", ...options,
    }, run),
    resolve: (args, developmentElectronDist = "", options = {}) => withDesktopQaTarget({
      args, root, localAppData: home, developmentElectronDist, outputName: "fixture", ...options,
    }, async (selected) => selected),
  };
}

function rendererURL(root) {
  return pathToFileURL(join(root, "dist", "ui", "index.html")).href;
}

async function verify(target, executable, actual = {}, pageUrl = rendererURL(target.appPath), observed = {}) {
  const page = { url: () => pageUrl };
  const handle = {};
  const app = {
    browserWindow(selected) {
      assert.equal(selected, page);
      assert.equal(observed.renderer, pageUrl);
      assert.equal(observed.loaded_app, target.appPath);
      return handle;
    },
    evaluate: async () => ({
      path: target.appPath,
      version: target.appVersion,
      electron: target.expectedElectron ?? "42.2.0",
      executable,
      ...actual,
    }),
  };
  const selected = await verifyDesktopQaWindow(target, app, page, observed);
  assert.deepEqual(selected, { app, page, nativeWindow: handle });
  return observed;
}

test("desktop launches isolate their home and remove Electron's Node mode without changing the host", async (t) => {
  const f = targets();
  const target = await f.resolve(["--app", f.staged]);
  // A real Windows environment cannot hold both spellings simultaneously.
  t.mock.property(process, "env", {
    agentsbridge_home: "old", AGENTSBRIDGE_HOME: "other",
    ELECTRON_RUN_AS_NODE: "1", electron_run_as_node: "alias", Path: "preserved",
  });
  const env = target.environment(f.home);
  assert.equal(env.AGENTSBRIDGE_HOME, f.home);
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.Path, "preserved");
  assert.equal(env.agentsbridge_home, process.platform === "win32" ? undefined : "old");
  assert.equal(env.electron_run_as_node, process.platform === "win32" ? undefined : "alias");
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(process.env.AGENTSBRIDGE_HOME, "other");
});

test("desktop QA resolves development, staged and installed launch contracts", async () => {
  const f = targets();
  const development = await f.resolve([]);
  assert.equal(development.mode, "development");
  assert.equal(development.executablePath, realpathSync(f.developmentExecutable));
  assert.deepEqual(development.launchPrefix, [realpathSync(f.root)]);
  assert.equal(development.bridgePath, join(realpathSync(f.root), "src", "bridge"));

  const staged = await f.resolve(["--app", f.staged]);
  assert.equal(staged.mode, "staged");
  assert.equal(staged.executablePath, development.executablePath);
  assert.equal(staged.report.executable, staged.executablePath);
  assert.equal(staged.report.expected_electron_version, "42.11.18");
  assert.deepEqual(staged.launchPrefix, [realpathSync(f.staged)]);
  assert.equal(staged.expectedElectron, development.expectedElectron);
  assert.equal(staged.bridgePath, join(realpathSync(f.staged), "src", "bridge"));

  const installed = await f.resolve(["--installed"]);
  assert.equal(installed.mode, "installed");
  assert.equal(installed.appPath, realpathSync(f.installed));
  assert.equal(installed.executablePath, realpathSync(f.executable));
  assert.equal(installed.expectedElectron, null);
  assert.deepEqual(installed.launchPrefix, []);
  assert.equal(installed.bridgePath, join(realpathSync(f.installed), "dist", "bridge"));
  writeFileSync(join(f.installed, "package.json"), '{"version":"2.0.0","imports":{"#bridge/*":"./src/bridge/*"}}');
  assert.equal((await f.resolve(["--installed"])).bridgePath, join(realpathSync(f.installed), "src", "bridge"));
  assert.equal((await f.resolve(["--installed", f.alternateExecutable])).executablePath, realpathSync(f.alternateExecutable));
});

test("desktop reports identify the runtime inputs actually selected in each layout", async () => {
  const f = targets();
  for (const args of [[], ["--app", f.staged], ["--installed"]]) {
    const setup = await f.resolve(args);
    const bridge = join(setup.bridgePath, "version.mjs");
    mkdirSync(setup.bridgePath, { recursive: true });
    writeFileSync(bridge, "first");
    await f.run(args, { outputName: "fixture" }, async (target) => {
      const { appPath, executablePath, report, writer: { path: reportPath } } = target;
      const read = () => JSON.parse(readFileSync(reportPath, "utf8"));
      assert.match(report.runtime_inputs_sha256, /^[a-f0-9]{64}$/);
      writeFileSync(join(appPath, "unrelated.md"), "notes");
      if (target.mode !== "development") writeFileSync(join(f.root, "dist/ui/index.html"), "other");
      target.verifyInputs();
      writeFileSync(bridge, "other");
      assert.throws(() => completeDesktopQaReport(target, report), /Desktop QA inputs changed/);
      assert.equal(read().ok, false);
      assert.match(read().error, /Desktop QA inputs changed/);
      writeFileSync(bridge, "first");
      target.verifyInputs();
      writeFileSync(executablePath, target.mode);
      assert.throws(() => target.verifyInputs(), /Desktop QA inputs changed/);
    });
  }
});

test("a late renderer rebuild cannot certify an already serialized desktop report", async () => {
  const f = targets();
  await f.run([], { outputName: "fixture" }, async (target) => {
    const change = {
      toJSON() {
        writeFileSync(join(target.appPath, "dist/ui/index.html"), "updated");
        return "last evidence";
      },
    };
    assert.throws(() => completeDesktopQaReport(target, { ...target.report, change }), /Desktop QA inputs changed/);
    const result = JSON.parse(readFileSync(target.writer.path, "utf8"));
    assert.equal(result.ok, false);
    assert.match(result.error, /Desktop QA inputs changed/);
  });
});

test("development and staged QA honor a shared runtime and require the selected binary", async () => {
  const f = targets({ createDevelopmentExecutable: false });
  for (const args of [[], ["--app", f.staged]]) {
    await assert.rejects(f.resolve(args), { code: "ENOENT" });
    assert.equal((await f.resolve(args, f.sharedDist)).executablePath, realpathSync(f.sharedExecutable));
    await assert.rejects(f.resolve(args, join(f.home, "missing")), { code: "ENOENT" });
  }
  assert.equal((await f.resolve(["--installed"], f.sharedDist)).executablePath, realpathSync(f.executable));
});

test("desktop QA loads the adapter and fixture envelope from the selected bridge", async () => {
  const f = targets();
  const legacy = await f.resolve(["--installed"]);
  writeFileSync(join(f.installed, "package.json"), '{"version":"2.0.0","imports":{"#bridge/*":"./src/bridge/*"}}');
  for (const [target, marker] of [
    [await f.resolve([]), "development"],
    [await f.resolve(["--app", f.staged]), "staged"],
    [await f.resolve(["--installed"]), "installed"],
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

test("desktop QA surfaces missing staged modules and broken installed modules", async () => {
  const f = targets();
  const staged = await f.resolve(["--app", f.staged]);
  const installed = await f.resolve(["--installed"]);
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
  const currentInstall = await f.resolve(["--installed"]);
  mkdirSync(join(currentInstall.bridgePath, "adapters"), { recursive: true });
  writeFileSync(join(currentInstall.bridgePath, "adapters", "base.mjs"), "export class AcpAdapter {}");
  await assert.rejects(loadDesktopQaAcpAdapter(currentInstall), { code: "ENOENT" });
  await assert.rejects(loadDesktopQaFixtureEvent(currentInstall), { code: "ENOENT" });
});

test("desktop QA rejects a bridge module that resolves outside the selected app", async () => {
  const f = targets();
  const development = await f.resolve([]);
  const staged = await f.resolve(["--app", f.staged]);
  const sourceAdapters = join(development.bridgePath, "adapters");
  mkdirSync(sourceAdapters, { recursive: true });
  writeFileSync(join(sourceAdapters, "acp.mjs"), "export class AcpAdapter {}");
  mkdirSync(staged.bridgePath, { recursive: true });
  symlinkSync(sourceAdapters, join(staged.bridgePath, "adapters"), "junction");
  await assert.rejects(loadDesktopQaBridgeFunction(staged, "adapters/acp.mjs", "AcpAdapter"), /escaped the selected app/);
});

test("live startup QA rejects a launcher from a legacy layout before setup", async () => {
  const f = targets();
  const options = { outputName: "ui-live", requireTargetLauncher: true };
  assert.equal((await f.resolve(["--app", f.staged], "", options)).mode, "staged");
  await assert.rejects(f.resolve(["--installed"], "", options), /no target-aware desktop launcher/);
  const report = JSON.parse(readFileSync(join(f.root, "outputs", "ui-live-installed", "report.json"), "utf8"));
  assert.equal(report.ok, false);
  assert.equal(report.executable, f.executable);
  assert.match(report.error, /no target-aware desktop launcher/);
  assert.equal((await f.resolve(["--installed"])).mode, "installed");

  writeFileSync(join(f.installed, "package.json"), '{"version":"2.0.0","imports":{"#bridge/*":"./src/bridge/*"}}');
  assert.equal((await f.resolve(["--installed"], "", options)).mode, "installed");
});

test("a wrong or missing QA target cannot fall back to the development build", async () => {
  const f = targets();
  for (const args of [["--app"], ["--typographical-error"], ["--installed", "--app"], ["--app", f.staged, "extra"]])
    await assert.rejects(f.resolve(args), /Usage:/);
  await assert.rejects(f.resolve(["--app", join(f.home, "missing")]), { code: "ENOENT" });
  await assert.rejects(f.resolve(["--installed", f.home]), /Expected an Electron executable/);
});

test("failure to resolve a selected desktop runtime replaces the previous result", async (t) => {
  const f = targets({ createDevelopmentExecutable: false });
  const outputOptions = { outputName: "ui-qa", installedOutputName: "installed-ui-qa" };
  const output = join(f.root, "outputs", "ui-qa-staged");
  mkdirSync(output, { recursive: true });
  const reportPath = join(output, "report.json");
  writeFileSync(reportPath, '{"ok":true}');
  await assert.rejects(f.resolve(["--app", f.staged], "", outputOptions), { code: "ENOENT" });
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.equal(report.ok, false);
  assert.equal(report.target_mode, "staged");
  assert.equal(report.app, f.staged);
  assert.equal(report.executable, f.developmentExecutable);
  assert.match(report.error, /ENOENT/);
  assert.equal(dirname((await f.resolve(["--installed"], "", outputOptions)).writer.path),
    join(f.root, "outputs", "installed-ui-qa"));

  writeFileSync(join(f.root, "outputs", "blocked-staged"), "");
  const diagnostic = t.mock.method(console, "error", () => {});
  await assert.rejects(f.resolve(["--app", f.staged], "", { outputName: "blocked" }), { code: "ENOENT" });
  assert.equal(diagnostic.mock.calls[0].arguments[0], "Desktop QA report write failed");
});

test("selecting a desktop target invalidates an earlier success before suite setup", async () => {
  const f = targets();
  const outputName = "paging-ui";
  const output = join(f.root, "outputs", "paging-ui-staged");
  mkdirSync(output, { recursive: true });
  const reportPath = join(output, "report.json");
  writeFileSync(reportPath, JSON.stringify({ ok: true, app: f.root, checks: ["old build"] }));

  const reader = reportPath + ".previous";
  linkSync(reportPath, reader);
  const target = await f.resolve(["--app", f.staged], "", { outputName });
  assert.deepEqual(JSON.parse(readFileSync(reportPath, "utf8")), { ok: false, ...target.report });
  assert.deepEqual(JSON.parse(readFileSync(reader, "utf8")).checks, ["old build"]);
  assert.equal(target.report.app, realpathSync(f.staged));
  assert.equal(target.writer.path, reportPath);
});

test("avatar QA invalidates only the selected target's linked verification report", async () => {
  const f = targets();
  const options = { outputName: "avatar-preview", reportFile: "app-verification.json" };
  const development = await f.resolve([], "", options);
  assert.equal(development.writer.path, join(f.root, "outputs", "avatar-preview", options.reportFile));
  writeFileSync(development.writer.path, '{"ok":true}');
  const staged = await f.resolve(["--app", f.staged], "", options);
  assert.equal(staged.writer.path, join(f.root, "outputs", "avatar-preview-staged", options.reportFile));
  assert.deepEqual(JSON.parse(readFileSync(staged.writer.path, "utf8")), { ok: false, ...staged.report });
  writeFileSync(staged.writer.path, '{"ok":true}');
  await assert.rejects(f.resolve(["--app", join(f.home, "missing")], "", options), { code: "ENOENT" });
  assert.match(JSON.parse(readFileSync(staged.writer.path, "utf8")).error, /ENOENT/);
  assert.deepEqual(JSON.parse(readFileSync(development.writer.path, "utf8")), { ok: true });
});

test("desktop QA confirms the live bridge belongs to the selected app build", async (t) => {
  const f = targets();
  const development = await f.resolve([]);
  const staged = await f.resolve(["--app", f.staged]);
  const incomplete = await f.resolve(["--installed"]);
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
  const url = await fixtureHttpUrl(t, (request, response) => {
    request.resume();
    response.end(JSON.stringify({ result: { build_id: build } }));
  });
  const descriptor = { url, token: "fixture" };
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

test("desktop QA rejects an incorrect application, version, renderer or runtime before input", async () => {
  const f = targets();
  const staged = await f.resolve(["--app", f.staged]);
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

  const installed = await f.resolve(["--installed"]);
  assert.equal((await verify(installed, f.executable)).electron_version, "42.2.0");
  await assert.rejects(verify(installed, f.alternateExecutable), /different executable/);
});

test("desktop QA cannot certify blank application or runtime versions", async () => {
  const f = targets();
  const installed = await f.resolve(["--installed"]);
  for (const electron of [undefined, "", "  "])
    await assert.rejects(verify(installed, f.executable, { electron }), /Electron runtime version/);
  writeFileSync(join(f.staged, "package.json"), JSON.stringify({ version: "  " }));
  await assert.rejects(f.resolve(["--app", f.staged]), /application has no version/);
  writeFileSync(join(f.root, "package.json"), JSON.stringify({ version: "4.1.0", devDependencies: { electron: "  " } }));
  await assert.rejects(f.resolve([]), /Electron runtime version/);
});

test("desktop QA cannot certify a renderer redirected to the development tree", async () => {
  const f = targets();
  const target = await f.resolve(["--app", f.staged]);
  const ui = join(f.staged, "dist", "ui");
  renameSync(ui, ui + "-old");
  symlinkSync(join(f.root, "dist", "ui"), ui, "junction");
  await assert.rejects(verify(target, f.developmentExecutable), /renderer.*outside the selected app/);
  await assert.rejects(verify(target, f.developmentExecutable, {}, rendererURL(f.root)), /renderer.*outside the selected app/);
});

test("desktop QA cannot certify a directory as its renderer", async () => {
  const f = targets();
  const target = await f.resolve([]);
  const html = join(f.root, "dist", "ui", "index.html");
  renameSync(html, html + "-old");
  mkdirSync(html);
  await assert.rejects(verify(target, f.developmentExecutable), /renderer.*file/);
});

test("desktop QA rejects missing or non-callable bridge functions at the loading boundary", async () => {
  const f = targets();
  const staged = await f.resolve(["--app", f.staged]);
  mkdirSync(staged.bridgePath, { recursive: true });
  for (const [file, name, source] of [
    ["daemon.mjs", "startDaemon", "export const startDaemon = 0;"],
    ["paths.mjs", "uiPipeFor", "export function pipeFor() {}"],
    ["process.mjs", "killTree", "export const killTree = {};"],
    ["ui-launcher.mjs", "uiLauncher", "export default function uiLauncher() {}"],
    ["version.mjs", "sourceVersion", "export const sourceVersion = 'id';"],
  ]) {
    writeFileSync(join(staged.bridgePath, file), source);
    await assert.rejects(loadDesktopQaBridgeFunction(staged, file, name), new RegExp(name));
  }
});

test("unambiguous invalid desktop arguments retire only the opted-in report", async () => {
  const f = targets();
  const options = { outputName: "qa" };
  const dev = await f.resolve([], "", options);
  const staged = await f.resolve(["--app", f.staged], "", options);
  const installed = await f.resolve(["--installed"], "", options);
  const reports = [dev, staged, installed];
  for (const [args, selected] of [
    [["--app"], staged],
    [["--app", f.staged, "extra"], staged],
    [["--installed", "  "], installed],
    [["--unknown"], undefined],
    [["--installed", "--app"], undefined],
  ]) {
    for (const target of reports) writeFileSync(target.writer.path, '{"ok":true}');
    await assert.rejects(f.resolve(args, "", options), /Usage:/);
    for (const target of reports) {
      const report = JSON.parse(readFileSync(target.writer.path, "utf8"));
      assert.equal(report.ok, selected !== target, args.join(" "));
      if (target === selected) assert.match(report.error, /Usage:/);
    }
  }
});

test("desktop QA refuses redirected report outputs without writing outside the worktree", async () => {
  for (const junction of ["outputs", "outputs/qa"]) {
    const f = targets();
    const source = join(f.root, junction);
    const destination = join(f.home, "external");
    mkdirSync(join(source, ".."), { recursive: true });
    mkdirSync(destination);
    symlinkSync(destination, source, "junction");
    await assert.rejects(f.resolve([], "", { outputName: "qa" }), /generated directory|escapes/);
    assert.deepEqual(readdirSync(destination), []);
  }
});

test("desktop QA rejects ambiguous suite and report names", async () => {
  const f = targets();
  for (const bad of ["", ".", "..", "../other", "nested/name"]) {
    await assert.rejects(f.resolve([], "", { outputName: bad }), /Invalid desktop QA output/);
    await assert.rejects(f.resolve([], "", { outputName: "qa", reportFile: bad }), /Invalid desktop QA output/);
    await assert.rejects(f.resolve(["--installed"], "", {
      outputName: "qa", installedOutputName: bad,
    }), /Invalid desktop QA output/);
  }
});

test("changing a worktree junction cannot transfer the active QA report or its diagnostics", async () => {
  const f = targets();
  const alias = join(f.home, "alias");
  symlinkSync(f.root, alias, "junction");
  const outside = join(f.staged, "outputs", "qa");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "report.json"), "unrelated");
  await f.run([], { root: alias, outputName: "qa" }, async (target) => {
    unlinkSync(alias);
    symlinkSync(f.staged, alias, "junction");
    await assert.rejects(f.run([], { outputName: "qa" }, async () => {}), /PROBE_ALREADY_RUNNING/);
    const evidence = await collectDesktopQaDiagnostics(target.writer, {
      "capture.png": async () => Buffer.from("frame"),
      "trace.json": async () => [1, 2],
    });
    assert.ok(evidence.every(item => item.saved));
    completeDesktopQaReport(target, target.report);
  });
  const output = join(f.root, "outputs", "qa");
  assert.deepEqual(readdirSync(outside), ["report.json"]);
  assert.equal(readFileSync(join(outside, "report.json"), "utf8"), "unrelated");
  assert.equal(readFileSync(join(output, "capture.png"), "utf8"), "frame");
  assert.deepEqual(JSON.parse(readFileSync(join(output, "trace.json"))), [1, 2]);
  assert.equal(JSON.parse(readFileSync(join(output, "report.json"))).ok, true);
});

test("desktop QA report ownership covers setup, execution, failure and release", async () => {
  const f = targets();
  const options = { outputName: "qa" };
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const original = new Error("original failure");
  const owner = assert.rejects(f.run([], options, async (target) => {
    started.resolve(target.writer.path);
    await finish.promise;
    throw original;
  }), (error) => error === original);
  try {
    const path = await started.promise;
    const pending = readFileSync(path, "utf8");
    assert.equal(JSON.parse(pending).ok, false);
    await assert.rejects(f.run([], options, () => assert.fail("unexpected second suite")), /PROBE_ALREADY_RUNNING/);
    assert.equal(readFileSync(path, "utf8"), pending);
    const other = await f.resolve(["--app", f.staged], "", options);
    assert.notEqual(other.writer.path, path);
  } finally {
    finish.resolve();
    await owner;
  }
  assert.equal(await f.run([], options, async () => "next"), "next");
});

for (const stage of ["sample", "events", "prepare", "launch", "wrong app", "startup", "verify", "renderer", "rebuilt", "close"]) {
  test("single-window replay owns the selected runtime and report through " + stage, async (t) => {
    const f = targets();
    const sample = stage === "sample";
    const args = sample ? ["--installed"] : ["--app", f.staged];
    const target = await f.resolve(args);
    const read = () => JSON.parse(readFileSync(target.writer.path, "utf8"));
    writeFileSync(target.writer.path, '{"ok":true}');
    fixtureTempDirectory(t, f.home);
    if (!sample && stage !== "prepare") {
      mkdirSync(target.bridgePath, { recursive: true });
      writeFileSync(join(target.bridgePath, "event-envelope.mjs"),
        'export function createEvent() { return { source: "staged" }; }');
    }
    const page = Object.assign(new EventEmitter(), {
      url: () => rendererURL(target.appPath),
      pageErrors: () => stage === "startup" ? [new Error("early renderer error")] : [],
    });
    const handle = {};
    let home, verified = 0, closed = 0;
    const app = {
      firstWindow: () => page,
      browserWindow(selected) { assert.equal(selected, page); return handle; },
      evaluate: () => ({
        path: stage === "wrong app" ? f.root : target.appPath,
        version: target.appVersion, executable: target.executablePath, electron: "42.11.18",
      }),
      close() {
        closed++;
        assert.ok(existsSync(home));
        if (stage === "renderer") page.emit("pageerror", new Error("late renderer error"));
        if (stage === "rebuilt") writeFileSync(join(target.appPath, "dist/ui/index.html"), "different application");
        if (stage === "verify" || stage === "close") throw new Error("close failed");
      },
    };
    const launch = t.mock.method(_electron, "launch", async (options) => {
      assert.equal(read().ok, false);
      assert.equal(options.executablePath, target.executablePath);
      home = options.env.AGENTSBRIDGE_HOME;
      const fixture = join(home, "events.jsonl");
      assert.deepEqual(options.args, sample ? ["--replay", "--qa"] : [target.appPath, "--replay", fixture, "--qa"]);
      if (!sample) assert.equal(readFileSync(fixture, "utf8"), '{"source":"staged"}\n');
      if (stage === "launch") throw new Error("launch failed");
      return app;
    });
    const errorField = sample ? "errors" : "renderer_errors";
    const running = verifyDesktopReplay({
      args, root: f.root, localAppData: f.home, developmentElectronDist: "",
      outputName: "fixture", prefix: "replay-", errorField,
      events: sample ? undefined : (create) => [create()],
      async verify(window) {
        verified++;
        const { attachment, ...selected } = window;
        assert.deepEqual(selected, { app, page, nativeWindow: handle });
        attachment("result.json").save({ verified });
        assert.deepEqual(JSON.parse(readFileSync(join(dirname(target.writer.path), "result.json"), "utf8")), { verified });
        if (stage === "verify") throw new Error("assertion failed");
        return { checks: ["verified"] };
      },
    });
    const errors = {
      prepare: /ENOENT/, launch: /launch failed/, "wrong app": /different application/,
      rebuilt: /Desktop QA inputs changed/,
      startup: /early renderer error/, verify: /assertion failed/, renderer: /late renderer error/, close: /close failed/,
    };
    if (stage in errors) {
      await assert.rejects(running, errors[stage]);
      const report = read();
      assert.equal(report.ok, false);
      assert.match(report.error, errors[stage]);
      assert.ok(existsSync(report.workspace_path));
      if (stage === "verify") assert.deepEqual(report.cleanup_errors, ["close failed"]);
      if (stage === "renderer") assert.equal(report.checks, undefined);
    } else {
      assert.deepEqual(await running, read());
      assert.equal(read().ok, true);
      assert.deepEqual(read().checks, ["verified"]);
      assert.equal(existsSync(home), false);
    }
    const expected = { startup: ["early renderer error"], renderer: ["late renderer error"] };
    assert.deepEqual(read()[errorField], expected[stage] ?? []);
    assert.equal(launch.mock.callCount(), Number(stage !== "prepare"));
    assert.equal(closed, Number(!["prepare", "launch"].includes(stage)));
    assert.equal(verified, Number(!["prepare", "launch", "wrong app", "startup"].includes(stage)));
  });
}

for (const stage of ["invalid recording", "presentation", "full"]) {
  test("desktop UI replay keeps the first failure and distinct profiles for " + stage, async (t) => {
    const f = targets();
    const args = ["--app", f.staged];
    const target = await f.resolve(args);
    writeFileSync(target.writer.path, '{"ok":true}');
    fixtureTempDirectory(t, f.home);
    const fixtures = join(f.staged, "fixtures");
    cpSync(new URL("../fixtures/", import.meta.url), fixtures, { recursive: true });
    if (stage === "invalid recording") writeFileSync(join(fixtures, "ui-replay.jsonl"), "{");
    mkdirSync(target.bridgePath, { recursive: true });
    writeFileSync(join(target.bridgePath, "event-envelope.mjs"),
      'export function createEvent(fields) { return { ...fields, source: "staged" }; }');
    let attempts = 0;
    const launch = t.mock.method(_electron, "launch", async () => { throw new Error("launch " + ++attempts); });
    await assert.rejects(f.run(args, { outputName: "fixture" }, (selected) => verifyUi(selected, stage !== "full")),
      stage === "invalid recording" ? SyntaxError : /launch 1/);
    const report = JSON.parse(readFileSync(target.writer.path, "utf8"));
    assert.equal(report.ok, false);
    assert.deepEqual(report.sessions, []);
    assert.equal(report.scope, stage === "full" ? "full" : "presentation");
    if (stage === "invalid recording") {
      assert.equal(report.phase, "prepare replay");
      assert.match(report.error, /JSON/);
      assert.equal(launch.mock.callCount(), 0);
      return;
    }
    const { workspace_path: workspace, phases } = report;
    assert.equal(report.phase, phases[0].phase);
    assert.equal(report.error, "launch 1");
    assert.deepEqual(phases.map(({ status }) => status),
      stage === "full" ? ["failed", "skipped", "failed"] : ["failed"]);
    if (stage === "full") {
      assert.equal(phases[1].blocked_by, phases[0].phase);
      assert.equal(phases[2].error, "launch 2");
    }
    const calls = launch.mock.calls.map(({ arguments: [options] }) => options);
    assert.equal(calls.length, stage === "full" ? 2 : 1);
    for (const [index, options] of calls.entries()) {
      const native = stage === "full" && index === 0;
      assert.equal(options.executablePath, target.executablePath);
      const home = join(workspace, native ? "native" : "handoff");
      assert.equal(options.env.AGENTSBRIDGE_HOME, home);
      assert.ok(existsSync(home));
      const path = join(workspace, native ? "ui-replay-four-agents.jsonl" : "ui-replay.jsonl");
      assert.deepEqual(options.args, [target.appPath, "--replay", path, "--qa"]);
      assert.equal(options.timeout, native ? 30000 : undefined);
      const text = readFileSync(path, "utf8");
      assert.ok(text.endsWith("\n"));
      assert.equal(text.includes('"source":"staged"'), native);
    }
  });
}

test("temporary replay writes cannot overwrite a fixture or escape the selected workspace", () => {
  const root = fixtureDirectory("ab-replay-files-");
  const workspace = createTemporaryDirectory("test-", { parent: root });
  const events = [{ id: "early", seq: 1, type: "unknown", time: "then" }];
  assert.throws(() => writeFixtureEvents(workspace, events, "../outside.jsonl"), /Invalid desktop/);
  const path = writeFixtureEvents(workspace, events, "events.jsonl");
  assert.throws(() => writeFixtureEvents(workspace, [], "events.jsonl"), { code: "EEXIST" });
  assert.equal(readFileSync(path, "utf8"), JSON.stringify(events[0]) + "\n");
  const row = { toJSON() {
    renameSync(workspace.path, join(root, "old"));
    mkdirSync(workspace.path);
    return events[0];
  } };
  assert.throws(() => writeFixtureEvents(workspace, [row], "other.jsonl"), /INVALID_TEMPORARY_DIRECTORY/);
  assert.throws(() => writeFixtureEvents(workspace, events, "events.jsonl"), /INVALID_TEMPORARY_DIRECTORY/);
  assert.deepEqual(readdirSync(workspace.path), []);
});

test("a dock restore reopens the original profile and replay with no QA overrides", async (t) => {
  const f = targets();
  const desktop = await f.resolve(["--app", f.staged]);
  const fixture = join(f.home, "recording.jsonl");
  const home = join(f.home, "native");
  const launch = t.mock.method(_electron, "launch", async (options) => options);
  const restored = await launchDesktopReplay(desktop, { home, fixture, qa: false });
  assert.equal(launch.mock.callCount(), 1);
  assert.deepEqual(restored.args, [desktop.appPath, "--replay", fixture]);
  assert.equal(restored.executablePath, desktop.executablePath);
  assert.equal(restored.env.AGENTSBRIDGE_HOME, home);
  assert.equal(restored.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(restored.timeout, undefined);
});

for (const stage of ["module", "event", "daemon"]) {
  test("paging reports failures during " + stage + " setup before driving Electron", async (t) => {
    const f = targets();
    const args = ["--app", f.staged];
    const desktop = await f.resolve(args);
    fixtureTempDirectory(t, f.home);
    writeFileSync(desktop.writer.path, '{"ok":true}');
    if (stage !== "module") {
      mkdirSync(desktop.bridgePath, { recursive: true });
      writeFileSync(join(desktop.bridgePath, "daemon.mjs"),
        'export function startDaemon() { throw new Error("daemon unavailable"); }');
      writeFileSync(join(desktop.bridgePath, "paths.mjs"), 'export function uiPipeFor() {}');
      writeFileSync(join(desktop.bridgePath, "event-envelope.mjs"), stage === "event"
        ? 'export function createEvent() { throw new Error("event unavailable"); }'
        : 'export function createEvent(row) { return { ...row, id: "staged-" + row.id }; }');
    }
    const launch = t.mock.method(_electron, "launch", () => assert.fail("unexpected desktop launch"));
    const run = f.run(args, { outputName: "fixture" }, target =>
      withProbeEnvironment(configure => verifyPaging(target, configure)));
    const error = stage === "module" ? /ENOENT/ : new RegExp(stage + " unavailable");
    await assert.rejects(run, error);
    assert.equal(launch.mock.callCount(), 0);
    const report = JSON.parse(readFileSync(desktop.writer.path, "utf8"));
    assert.equal(report.ok, false);
    assert.match(report.error, error);
    assert.equal(report.phase, {
      module: "load paging bridge modules",
      event: "prepare paging history",
      daemon: "start the paging fixture bridge",
    }[stage]);
    if (stage === "module") {
      assert.equal(report.workspace_path, undefined);
      return;
    }
    const home = join(report.workspace_path, "main");
    const file = join(home, "events.jsonl");
    if (stage === "event") {
      assert.equal(existsSync(file), false);
      return;
    }
    const lines = readFileSync(file, "utf8").trimEnd().split("\n").map(JSON.parse);
    assert.equal(lines.filter(row => row.type === "collaboration.started").length, 40);
    const latest = lines.filter(row => row.collab_id === "history-39");
    assert.equal(latest.filter(row => row.type === "message.sent").length, 260);
    assert.equal(latest.filter(row => row.type === "command.completed").length, 104);
    for (const [i, row] of lines.entries()) {
      assert.equal(row.seq, i + 1);
      assert.equal(row.id, "staged-page-" + row.seq);
    }
    const deliveries = lines.filter(row => row.type === "artifact.delivered");
    assert.equal(deliveries.length, 2);
    for (const { data } of deliveries) {
      const bytes = readFileSync(data.path);
      assert.equal(data.bytes, bytes.length);
      assert.equal(data.sha256, contentSha256(bytes));
    }
    const accepted = lines.find(row => row.type === "review.recorded" && row.data.accept);
    assert.deepEqual(accepted.data.artifact_ids, [deliveries[0].id]);
    assert.equal(accepted.collab_id, deliveries[0].collab_id);
  });
}

test("a completed QA target cannot write through a subsequent report lock", async (t) => {
  const f = targets();
  const stale = await f.resolve([]);
  t.mock.method(console, "error", () => {});
  await f.run([], { outputName: "fixture" }, async (current) => {
    const pending = readFileSync(current.writer.path);
    assert.throws(() => completeDesktopQaReport(stale, { old: true }), /REPORT_CLOSED/);
    assert.deepEqual(readFileSync(current.writer.path), pending);
    completeDesktopQaReport(current, { current: true });
  });
  assert.equal(JSON.parse(readFileSync(stale.writer.path, "utf8")).current, true);
});
