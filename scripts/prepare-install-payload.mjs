import { statSync } from "node:fs";
import { join } from "node:path";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import {
  installedDesktopExecutableName,
  runtimeDescriptorFile,
  serializeRuntimeDescriptor,
} from "../src/bridge/runtime-descriptor.mjs";
import {
  packageReadme,
  prepareInstallPayload,
  stagedAppDirectory,
  verifyInstallDestination,
} from "./package-integrity.mjs";

/** @param {string[]} args */
function preparePayload(args) {
  const [root, destination, target, installBase, ...shortcuts] = args;
  if (!root || !destination || !target || !installBase)
    throw new Error("Expected the project, payload, app target, and installation directories.");
  const payload = prepareInstallPayload(join(root, stagedAppDirectory), destination);
  const files = payload.files.filter((file) => file.toLowerCase() !== runtimeDescriptorFile);
  const hashes = Object.fromEntries(files.map(file => [file, payload.hashes.get(file)]));
  const paths = verifyInstallDestination(files, target, installBase, root, shortcuts);
  const executable = join(paths.installBase, installedDesktopExecutableName);
  if (!statSync(executable, { throwIfNoEntry: false })?.isFile())
    throw new Error(`Existing Electron application runtime not found: ${executable}`);
  const runtime = {
    file: runtimeDescriptorFile,
    content: serializeRuntimeDescriptor({ node: process.execPath, electron: executable }),
  };
  const response = JSON.stringify({
    version: payload.version, files, hashes, readme: packageReadme, ...paths, executable, runtime,
  });
  // Windows PowerShell reads native command output using the console encoding.
  console.log(response.replace(/[^\x00-\x7f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`));
}

if (isDirectRun(import.meta)) preparePayload(process.argv.slice(2));
