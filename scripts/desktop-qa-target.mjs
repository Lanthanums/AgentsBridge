import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { callEndpoint } from "../src/bridge/client.mjs";
import { defaultInstalledDesktopExecutable, developmentDesktopExecutable } from "../src/bridge/runtime-descriptor.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";
import { containsPath } from "../src/bridge/path-containment.mjs";

function manifest(root) {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
}

function writeTargetReport(output, report) {
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "report.json"), JSON.stringify({ ok: false, ...report }, null, 2));
}

export function resolveDesktopQaTarget({
  args = process.argv.slice(2),
  root = projectRoot,
  localAppData = process.env.LOCALAPPDATA,
  developmentElectronDist = process.env.ELECTRON_OVERRIDE_DIST_PATH,
  command = basename(process.argv[1] ?? "desktop-qa"),
  outputName,
  installedOutputName = outputName && `${outputName}-installed`,
  requireTargetLauncher = false,
} = {}) {
  const [flag, path] = args;
  const hasPath = args.length === 2 && path.trim().length > 0 && !path.startsWith("--");
  const installed = flag === "--installed" && (args.length === 1 || hasPath);
  const staged = flag === "--app" && hasPath;
  if (args.length && !installed && !staged)
    throw new Error(`Usage: ${command} [--installed [executable] | --app <staged app directory>]`);
  const mode = installed ? "installed" : staged ? "staged" : "development";
  const output = outputName && join(root, "outputs",
    installed ? installedOutputName : staged ? `${outputName}-staged` : outputName);
  const report = { target_mode: mode, installed };
  let target;
  try {
    target = resolveTarget({ mode, path, root, localAppData, developmentElectronDist, report, requireTargetLauncher });
  } catch (error) {
    if (output) {
      try {
        writeTargetReport(output, { ...report, error: error.message });
      } catch (reportError) {
        console.error("Desktop QA report write failed", reportError.message);
      }
    }
    throw error;
  }
  if (output) writeTargetReport(output, report);
  return { ...target, output };
}

function resolveTarget({ mode, path, root, localAppData, developmentElectronDist, report, requireTargetLauncher }) {
  const installed = mode === "installed";
  const staged = mode === "staged";
  if (installed && !path && !localAppData)
    throw new Error("LOCALAPPDATA is required for the default installed target");
  if (!installed) report.app = staged ? path : root;
  report.executable = installed
    ? path ?? defaultInstalledDesktopExecutable(localAppData)
    : developmentDesktopExecutable(root, developmentElectronDist);
  const executablePath = realpathSync(report.executable);
  report.executable = executablePath;
  if (!statSync(executablePath).isFile())
    throw new Error(`Expected an Electron executable: ${executablePath}`);
  if (installed) report.app = join(dirname(executablePath), "resources", "app");
  const appPath = realpathSync(report.app);
  report.app = appPath;
  const selected = manifest(appPath);
  // Older applications launched desktop code against a second bridge copy.
  const usesSourceBridge = mode === "development" || selected.imports?.["#bridge/*"] === "./src/bridge/*";
  const bridgeDirectory = usesSourceBridge ? "src/bridge" : "dist/bridge";
  const { version: appVersion } = selected;
  assert.ok(typeof appVersion === "string" && appVersion, "The selected application has no version");
  const expectedElectron = installed ? null : (staged ? manifest(root) : selected).devDependencies?.electron;
  if (!installed)
    assert.ok(typeof expectedElectron === "string" && expectedElectron, "The worktree has no Electron runtime version");
  report.app_version = appVersion;
  if (expectedElectron) report.expected_electron_version = expectedElectron;
  if (requireTargetLauncher && !usesSourceBridge)
    throw new Error("The selected layout has no target-aware desktop launcher for live startup QA");
  return {
    mode,
    appPath,
    executablePath,
    launchPrefix: installed ? [] : [appPath],
    bridgePath: join(appPath, bridgeDirectory),
    legacyInstalledBridge: installed && !usesSourceBridge,
    appVersion,
    expectedElectron,
    report,
  };
}

export async function loadDesktopQaBridgeModule(target, file) {
  const modulePath = realpathSync(join(target.bridgePath, file));
  assert.ok(containsPath(target.bridgePath, modulePath), "Desktop QA bridge module escaped the selected app");
  return import(pathToFileURL(modulePath).href);
}

function needsLegacyInstalledModule(target, file) {
  return target.legacyInstalledBridge &&
    !lstatSync(join(target.bridgePath, file), { throwIfNoEntry: false });
}

export async function loadDesktopQaAcpAdapter(target) {
  const current = "adapters/acp.mjs";
  const file = needsLegacyInstalledModule(target, current) ? "adapters/base.mjs" : current;
  const { AcpAdapter } = await loadDesktopQaBridgeModule(target, file);
  assert.equal(typeof AcpAdapter, "function", "The selected bridge has no ACP adapter");
  return AcpAdapter;
}

export async function loadDesktopQaFixtureEvent(target) {
  const current = "event-envelope.mjs";
  // Older installed v2 reporters consume the same envelope but did not export its constructor.
  const { createEvent } = needsLegacyInstalledModule(target, current)
    ? await import("../src/bridge/event-envelope.mjs")
    : await loadDesktopQaBridgeModule(target, current);
  assert.equal(typeof createEvent, "function", "The selected fixture has no event constructor");
  return createEvent;
}

export async function verifyDesktopQaWindow(target, app, page, observed = {}) {
  const loaded = await app.evaluate(({ app }) => ({
    path: app.getAppPath(),
    version: app.getVersion(),
    electron: process.versions.electron,
    executable: process.execPath,
  }));
  Object.assign(observed, {
    loaded_app: loaded.path,
    renderer: page.url(),
  });
  verifyDesktopQaRuntime(target, loaded, observed);
  assert.equal(realpathSync(loaded.path), target.appPath, "Electron loaded a different application");
  await verifyDesktopQaRenderer(target, page, observed);
  return observed;
}

export async function verifyDesktopQaBridge(target, descriptor, observed) {
  const { sourceVersion } = await loadDesktopQaBridgeModule(target, "version.mjs");
  const expected = sourceVersion();
  observed.bridge_build_id = expected;
  assert.ok(typeof expected === "string" && expected.trim(), "the selected application bridge has no build ID");
  const running = await callEndpoint(descriptor, "ping", {}, { signal: AbortSignal.timeout(3000) });
  const actual = running?.build_id;
  observed.running_bridge_build_id = actual;
  assert.ok(typeof actual === "string" && actual.trim(), "the running fixture bridge has no build ID");
  assert.equal(actual, expected, "the fixture bridge belongs to a different build");
}

export function verifyDesktopQaRuntime(target, loaded, observed) {
  Object.assign(observed, {
    loaded_app_version: loaded.version,
    electron_version: loaded.electron,
    runtime_executable: loaded.executable,
  });
  assert.equal(loaded.version, target.appVersion, "Electron reported a different application version");
  observed.runtime_executable = realpathSync(loaded.executable);
  assert.equal(observed.runtime_executable, target.executablePath, "Electron launched a different executable");
  if (target.expectedElectron)
    assert.equal(
      loaded.electron,
      target.expectedElectron,
      "Unexpected verification Electron runtime. Run npm ci in this worktree.",
    );
}

export async function verifyDesktopQaRenderer(target, page, observed) {
  if (page.url() === "about:blank")
    await page.waitForURL((url) => url.href !== "about:blank", { timeout: 10000 });
  observed.renderer = page.url();
  const renderer = new URL(observed.renderer);
  assert.equal(renderer.protocol, "file:", "Electron loaded a non-file renderer");
  assert.equal(
    realpathSync(fileURLToPath(renderer)),
    realpathSync(join(target.appPath, "dist", "ui", "index.html")),
    "Electron loaded a renderer from a different application",
  );
  return observed;
}
