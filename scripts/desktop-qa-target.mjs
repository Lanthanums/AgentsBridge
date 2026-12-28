import { desktopReceipt, verifyDesktopPackage } from "./desktop-package.mjs";
import { artifactFiles, hashArtifactFiles } from "./artifact-files.mjs";
import { bridgeDirectory, bundledDirectories, stagedRuntimeFiles } from "./build-stamp.mjs";
import { requireVerificationName, withProbeOutput } from "./verification-run.mjs";
import assert from "node:assert/strict";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { artifactFileAtRevision } from "../src/bridge/artifact-files.mjs";
import { nativeDirectory } from "../src/bridge/native-helpers.mjs";
import { desktopEnvironment } from "../src/bridge/launch-environment.mjs";
import { callEndpoint } from "../src/bridge/client.mjs";
import { defaultInstalledDesktopExecutable, developmentDesktopExecutable, rendererBundle, replayBundle, runtimeDescriptorFile } from "../src/bridge/runtime-descriptor.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { observeSafely } from "../src/bridge/system-errors.mjs";
import { containsPath } from "../src/bridge/path-containment.mjs";

/**
 * @typedef {"development" | "staged" | "installed"} Mode
 * @typedef {{
 *   args?: readonly string[], root?: string, localAppData?: string, developmentElectronDist?: string,
 *   command?: string, outputName: string, reportFile?: string, installedOutputName?: string,
 *   requireTargetLauncher?: boolean
 * }} TargetOptions
 * @typedef {{
 *   target_mode: Mode, installed: boolean, app?: string, executable?: string,
 *   app_version?: string, expected_electron_version?: string, runtime_inputs_sha256?: string
 * }} TargetReport
 * @typedef {import("playwright").JSHandle<import("electron").BrowserWindow>} NativeWindow
 * @typedef {Awaited<ReturnType<typeof loadDesktopQaFixtureEvent>>} FixtureEvent
 * @typedef {Awaited<ReturnType<typeof verifyDesktopQaWindow>>} DesktopQaWindow
 * @typedef {ReturnType<typeof resolveTarget>} DesktopQaTarget
 * @typedef {DesktopQaTarget & {writer: import("./verification-run.mjs").VerificationWriter}} DesktopQaRun
 */

/** @param {string} root */
function manifest(root) {
  /** @type {unknown} */
  const data = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.ok(isJsonObject(data), "Invalid application package.json");
  return data;
}

// Bind the report to the app chosen for this run, including replay samples.
// Older installs can omit modern helpers and carry the bridge under dist.
/** @param {string} root @param {string} bridge */
function desktopInputs(root, bridge) {
  const files = [];
  for (const name of ["package.json", runtimeDescriptorFile, ...stagedRuntimeFiles]) {
    const path = join(root, name);
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file) continue;
    assert.ok(file.isFile() && containsPath(root, realpathSync(path)), "Invalid desktop QA input: " + name);
    files.push(name);
  }
  for (const directory of [bridge, ...bundledDirectories, nativeDirectory, "assets", replayBundle.directory]) {
    const path = join(root, directory);
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    assert.ok(containsPath(root, realpathSync(path)), "Desktop QA inputs outside the selected app: " + directory);
    files.push(...artifactFiles(root, directory));
  }
  return hashArtifactFiles(root, files);
}

// Route to one report before starting the fixture. Unknown or conflicting
// selectors identify no report, so never invalidate another suite on a guess.
/**
 * @template T
 * @param {TargetOptions} options @param {(target: DesktopQaRun) => Promise<T>} run
 */
export async function withDesktopQaTarget({
  args = process.argv.slice(2),
  root: requestedRoot = projectRoot,
  localAppData = process.env.LOCALAPPDATA,
  developmentElectronDist = process.env.ELECTRON_OVERRIDE_DIST_PATH,
  command = basename(process.argv[1] ?? "desktop-qa"),
  outputName,
  reportFile = "report.json",
  installedOutputName = `${outputName}-installed`,
  requireTargetLauncher = false,
}, run) {
  const [flag, path] = args;
  const installed = flag === "--installed";
  const staged = flag === "--app";
  const usage = `Usage: ${command} [--installed [executable] | --app <staged app directory>]`;
  if ((args.length && !installed && !staged) || args.slice(1).some((arg) => arg === "--app" || arg === "--installed"))
    throw new Error(usage);
  for (const name of [outputName, installedOutputName, reportFile]) requireVerificationName(name);

  // The SQLite lock owns the physical project. Diagnostics and the report
  // must use that same directory if a worktree alias moves during the run.
  const root = realpathSync(requestedRoot);
  const mode = installed ? "installed" : staged ? "staged" : "development";
  /** @type {TargetReport} */
  const report = { target_mode: mode, installed };
  /** @type {DesktopQaTarget | undefined} */
  let target;
  /** @type {unknown} */
  let failure;
  try {
    const hasPath = args.length === 2 && path !== undefined && path.trim().length > 0 && !path.startsWith("--");
    if ((staged || (installed && args.length > 1)) && !hasPath) throw new Error(usage);
    target = resolveTarget({ mode, path, root, localAppData, developmentElectronDist, report, requireTargetLauncher });
  } catch (error) {
    failure = error;
  }

  const diagnostic = "Desktop QA report write failed";
  try {
    const name = installed ? installedOutputName : staged ? `${outputName}-staged` : outputName;
    const output = join(root, "outputs", name);
    const reportPath = join(output, reportFile);
    return await withProbeOutput(root, reportPath, async (writer) => {
      if (!target) {
        writer.fail(failure, () => ({ ...report, ok: false }), diagnostic);
        throw failure;
      }
      writer.publish({ ...report, ok: false });
      return run({ ...target, writer });
    });
  } catch (error) {
    // Storage or a competing writer cannot mask the original selection error.
    if (target || error === failure) throw error;
    observeSafely(() => console.error(diagnostic, error));
    throw failure;
  }
}

/**
 * @param {{mode: Mode, path?: string, root: string, localAppData?: string,
 *   developmentElectronDist?: string, report: TargetReport, requireTargetLauncher: boolean}} selection
 */
function resolveTarget({ mode, path, root, localAppData, developmentElectronDist, report, requireTargetLauncher }) {
  const installed = mode === "installed";
  const staged = mode === "staged";
  if (!installed) report.app = staged ? path : root;
  report.executable = installed
    ? path ?? defaultInstalledDesktopExecutable(localAppData)
    : developmentDesktopExecutable(root, developmentElectronDist);
  const executablePath = realpathSync(report.executable);
  report.executable = executablePath;
  const executable = statSync(executablePath, { bigint: true });
  if (!executable.isFile())
    throw new Error(`Expected an Electron executable: ${executablePath}`);
  if (installed) report.app = join(dirname(executablePath), "resources", "app");
  assert.ok(report.app, "Expected an application directory");
  const appPath = realpathSync(report.app);
  report.app = appPath;
  const selected = manifest(appPath);
  // Older applications launched desktop code against a second bridge copy.
  const usesSourceBridge = mode === "development" ||
    (isJsonObject(selected.imports) && selected.imports["#bridge/*"] === "./src/bridge/*");
  const bridge = usesSourceBridge ? bridgeDirectory : "dist/bridge";
  const { version: appVersion } = selected;
  assert.ok(typeof appVersion === "string" && appVersion.trim(), "The selected application has no version");
  const directory = dirname(executablePath);
  const pair = installed && lstatSync(join(directory, desktopReceipt), { throwIfNoEntry: false })
    ? verifyDesktopPackage(directory) : undefined;
  let expectedElectron = pair?.electron ?? null;
  if (!installed) {
    const { devDependencies } = staged ? manifest(root) : selected;
    const version = isJsonObject(devDependencies) && devDependencies.electron;
    assert.ok(typeof version === "string" && version.trim(), "The worktree has no Electron runtime version");
    expectedElectron = version;
  }
  report.app_version = appVersion;
  if (expectedElectron) report.expected_electron_version = expectedElectron;
  if (requireTargetLauncher && !usesSourceBridge)
    throw new Error("The selected layout has no target-aware desktop launcher for live startup QA");
  const inputs = desktopInputs(appPath, bridge);
  report.runtime_inputs_sha256 = inputs;
  return {
    /** @returns {undefined} */
    verifyInputs() {
      if (pair) verifyDesktopPackage(directory, pair);
      if (!artifactFileAtRevision(executablePath, executable) || desktopInputs(appPath, bridge) !== inputs)
        throw new Error("Desktop QA inputs changed during verification");
    },
    mode,
    appPath,
    executablePath,
    environment: desktopEnvironment,
    launchPrefix: installed ? [] : [appPath],
    bridgePath: join(appPath, bridge),
    legacyInstalledBridge: installed && !usesSourceBridge,
    appVersion,
    expectedElectron,
    report,
  };
}

// The file is selected at runtime. Type-check the requested named function
// against its current owner and verify it exists in the selected application.
/**
 * @typedef {typeof import("../src/bridge/daemon.mjs").startDaemon} StartDaemon
 * @typedef {Awaited<ReturnType<StartDaemon>>} RunningDaemon
 * @typedef {{readonly [K in keyof RunningDaemon]: K extends "journal" | "engine"
 *   ? Readonly<RunningDaemon[K]> : RunningDaemon[K]}} FixtureDaemon
 * @typedef {Pick<typeof import("../src/bridge/adapters/acp.mjs"), "AcpAdapter">} QaAcp
 * @typedef {{
 *   "daemon.mjs": {startDaemon: (...args: Parameters<StartDaemon>) => Promise<FixtureDaemon>},
 *   "paths.mjs": Pick<typeof import("../src/bridge/paths.mjs"), "uiPipeFor">,
 *   "ui-launcher.mjs": Pick<typeof import("../src/bridge/ui-launcher.mjs"), "uiLauncher">,
 *   "process.mjs": Pick<typeof import("../src/bridge/process.mjs"), "killTree">,
 *   "version.mjs": Pick<typeof import("../src/bridge/version.mjs"), "sourceVersion">,
 *   "event-envelope.mjs": Pick<typeof import("../src/bridge/event-envelope.mjs"), "createEvent">,
 *   "adapters/acp.mjs": QaAcp,
 *   "adapters/base.mjs": QaAcp
 * }} BridgeModules
 */
/**
 * @template {keyof BridgeModules} Source
 * @template {keyof BridgeModules[Source] & string} Name
 * @param {DesktopQaTarget} target @param {Source} file @param {Name} name
 * @returns {Promise<BridgeModules[Source][Name]>}
 */
export async function loadDesktopQaBridgeFunction(target, file, name) {
  const modulePath = realpathSync(join(target.bridgePath, file));
  assert.ok(containsPath(target.bridgePath, modulePath), "Desktop QA bridge module escaped the selected app");
  const loaded = await import(pathToFileURL(modulePath).href);
  assert.equal(typeof loaded[name], "function", `The selected ${file} has no function ${name}`);
  return loaded[name];
}

/** @param {DesktopQaTarget} target @param {string} file */
function needsLegacyInstalledModule(target, file) {
  return target.legacyInstalledBridge &&
    !lstatSync(join(target.bridgePath, file), { throwIfNoEntry: false });
}

/** @param {DesktopQaTarget} target */
export async function loadDesktopQaAcpAdapter(target) {
  const current = "adapters/acp.mjs";
  const file = needsLegacyInstalledModule(target, current) ? "adapters/base.mjs" : current;
  return loadDesktopQaBridgeFunction(target, file, "AcpAdapter");
}

/** @param {DesktopQaTarget} target */
export async function loadDesktopQaFixtureEvent(target) {
  const current = "event-envelope.mjs";
  // Older installed v2 reporters consume the same envelope but did not export its constructor.
  return needsLegacyInstalledModule(target, current)
    ? (await import("../src/bridge/event-envelope.mjs")).createEvent
    : loadDesktopQaBridgeFunction(target, current, "createEvent");
}

/**
 * @param {DesktopQaTarget} target @param {import("playwright").ElectronApplication} app
 * @param {import("playwright").Page} page @param {Record<string, unknown>} observed
 */
export async function verifyDesktopQaWindow(target, app, page, observed) {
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
  // Playwright returns an untyped handle. Pair it with the page that passed
  // the checks, even when another window is first in Electron's window list.
  /** @type {NativeWindow} */
  const nativeWindow = await app.browserWindow(page);
  return { app, page, nativeWindow };
}

/**
 * @param {DesktopQaTarget} target @param {import("../src/bridge/paths.mjs").BridgeEndpoint} descriptor
 * @param {Record<string, unknown>} observed
 */
export async function verifyDesktopQaBridge(target, descriptor, observed) {
  const sourceVersion = await loadDesktopQaBridgeFunction(target, "version.mjs", "sourceVersion");
  const expected = sourceVersion();
  observed.bridge_build_id = expected;
  assert.ok(typeof expected === "string" && expected.trim(), "the selected application bridge has no build ID");
  const running = await callEndpoint(descriptor, "ping", {}, { signal: AbortSignal.timeout(3000) });
  const actual = isJsonObject(running) ? running.build_id : undefined;
  observed.running_bridge_build_id = actual;
  assert.ok(typeof actual === "string" && actual.trim(), "the running fixture bridge has no build ID");
  assert.equal(actual, expected, "the fixture bridge belongs to a different build");
}

/**
 * @param {DesktopQaTarget} target @param {{version: string, electron: string | undefined, executable: string}} loaded
 * @param {Record<string, unknown>} observed
 */
export function verifyDesktopQaRuntime(target, loaded, observed) {
  Object.assign(observed, {
    loaded_app_version: loaded.version,
    electron_version: loaded.electron,
    runtime_executable: loaded.executable,
  });
  assert.equal(loaded.version, target.appVersion, "Electron reported a different application version");
  observed.runtime_executable = realpathSync(loaded.executable);
  assert.equal(observed.runtime_executable, target.executablePath, "Electron launched a different executable");
  assert.ok(typeof loaded.electron === "string" && loaded.electron.trim(), "Missing Electron runtime version");
  if (target.expectedElectron)
    assert.equal(
      loaded.electron,
      target.expectedElectron,
      "Unexpected verification Electron runtime. Run npm ci in this worktree.",
    );
}

/**
 * @param {DesktopQaTarget} target @param {import("playwright").Page} page
 * @param {Record<string, unknown>} observed
 */
export async function verifyDesktopQaRenderer(target, page, observed) {
  if (page.url() === "about:blank")
    await page.waitForURL((url) => url.href !== "about:blank", { timeout: 10000 });
  const address = page.url();
  observed.renderer = address;
  const renderer = new URL(address);
  assert.equal(renderer.protocol, "file:", "Electron loaded a non-file renderer");
  const expected = realpathSync(join(target.appPath, rendererBundle.directory, rendererBundle.page));
  assert.ok(containsPath(target.appPath, expected), "Electron renderer is outside the selected app");
  assert.ok(statSync(expected).isFile(), "Expected the Electron renderer to be a file");
  assert.equal(
    realpathSync(fileURLToPath(renderer)),
    expected,
    "Electron loaded a renderer from a different application",
  );
  return observed;
}
