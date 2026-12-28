import { once } from "node:events";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { projectRoot } from "../src/bridge/discover.mjs";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { bridgePipe, dataHome } from "../src/bridge/paths.mjs";
import { containsPath } from "../src/bridge/path-containment.mjs";
import { installedDesktopExecutableName, loadRuntime, runtimeDescriptorFile, serializeRuntimeDescriptor } from "../src/bridge/runtime-descriptor.mjs";
import { publishFile, snapshotOutput } from "../src/bridge/file-publication.mjs";
import { verifyStagedBuild } from "./build-stamp.mjs";
import { desktopReleaseBuild } from "./release-native.mjs";
import { verifyDesktopReplay } from "./desktop-qa-replay.mjs";
import { desktopDirectory, verifyDesktopPackage } from "./desktop-package.mjs";
import { archiveBlobs, snapshotData, stageHistoryIndex } from "./install-snapshot.mjs";
import { inspectInstallation, installDesktop, recoverInstallation } from "./install-transaction.mjs";
import { verifyApplicationPackage } from "./package-integrity.mjs";
import { prepareInstall } from "./prepare-install.mjs";

/** @param {string} location @param {string} name */
export async function testDesktopStartup(location, name) {
  const report = await verifyDesktopReplay({
    args: ["--installed", join(location, installedDesktopExecutableName)],
    outputName: name,
    prefix: "ab-install-test-",
    errorField: "errors",
    async verify({ nativeWindow, page }) {
      await nativeWindow.evaluate(window => window.setIgnoreMouseEvents(true));
      await page.locator(".canvas .agent-avatar").first().waitFor({ state: "visible", timeout: 15000 });
      if (!await nativeWindow.evaluate(window => window.isVisible() && !window.isDestroyed()))
        throw new Error("The installed desktop did not show its main window");
      return { checks: ["isolated replay window and renderer ready"] };
    },
  });
  if (!report.ok) throw new Error("The installed desktop could not start");
}

// After idle shutdown, hold the same service slot the daemon uses. A client
// cannot recreate the bridge while its journal is being backed up.
async function serviceSlot() {
  const { stoppedBuild } = await prepareInstall();
  const server = createServer(socket => socket.destroy());
  server.listen(bridgePipe);
  await once(server, "listening");
  return { stoppedBuild, close: () => server.close() };
}

/** @param {string} root @param {string | undefined} legacyDigest */
async function apply(root, legacyDigest) {
  if ([projectRoot, dataHome].some(path => containsPath(root, path) || containsPath(path, root)))
    throw new Error("The installation must be separate from the project and personal data.");
  const recovery = recoverInstallation(root);
  if (recovery.status !== "clear") {
    if (recovery.status === "blocked") throw new Error("INSTALL_RECOVERY_REQUIRED: inspect the original and backup");
    const slot = await serviceSlot();
    try {
      recoverInstallation(root, true);
    } finally { slot.close(); }
  }
  const source = join(projectRoot, desktopDirectory);
  const app = join(source, "resources/app");
  const executable = join(root, installedDesktopExecutableName);
  const descriptor = loadRuntime(app);
  if (descriptor.electron !== executable || descriptor.node !== process.execPath)
    throw new Error("The packaged runtime differs from this destination. Rebuild the desktop package for this path.");
  verifyDesktopPackage(source);
  verifyApplicationPackage(app);
  verifyStagedBuild(projectRoot, app, desktopReleaseBuild(projectRoot).stamp);
  const runtime = join(projectRoot, runtimeDescriptorFile);
  const binding = snapshotOutput(runtime, { allowMissing: true });
  /** @type {Awaited<ReturnType<typeof serviceSlot>> | undefined} */
  let slot;
  let dataBackup, indexedEvents;
  try {
    const result = await installDesktop(root, source, {
      legacyDigest,
      testLaunch: location => testDesktopStartup(location, location === root ? "install-final" : "install-preflight"),
      async beforeSwitch() {
        // Prewarm before taking the service slot. The snapshot rechecks membership.
        archiveBlobs(dataHome);
        using index = stageHistoryIndex(dataHome);
        slot = await serviceSlot();
        dataBackup = snapshotData(dataHome);
        index?.activate(slot.stoppedBuild);
        indexedEvents = index?.count;
      },
    });
    publishFile(runtime, serializeRuntimeDescriptor(descriptor), undefined, { expectedPrevious: binding.bytes ?? null });
    return { ...result, executable, dataBackup, indexedEvents };
  } finally {
    slot?.close();
  }
}

if (isDirectRun(import.meta)) {
  const { values } = parseArgs({ options: {
    root: { type: "string" }, action: { type: "string" }, legacy: { type: "string" },
  } });
  if (!values.root || !["inspect", "recovery", "apply"].includes(values.action ?? ""))
    throw new Error("Expected an explicit installation directory and action");
  const root = resolve(values.root);
  const result = values.action === "inspect" ? inspectInstallation(root) :
    values.action === "recovery" ? recoverInstallation(root) : await apply(root, values.legacy);
  console.log(JSON.stringify(result).replace(/[^\x00-\x7f]/g,
    char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")));
}
