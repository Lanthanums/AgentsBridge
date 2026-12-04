import { statSync } from "node:fs";
import { join } from "node:path";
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

const [root, destination, target, installBase, ...shortcuts] = process.argv.slice(2);
if (!root || !destination || !target || !installBase)
  throw new Error("Expected the project, payload, app target, and installation directories.");
const { version, files: packagedFiles } = prepareInstallPayload(join(root, stagedAppDirectory), destination);
const files = packagedFiles.filter((file) => file.toLowerCase() !== runtimeDescriptorFile);
const paths = verifyInstallDestination(files, target, installBase, root, shortcuts);
const executable = join(paths.installBase, installedDesktopExecutableName);
if (!statSync(executable, { throwIfNoEntry: false })?.isFile())
  throw new Error(`Existing Electron application runtime not found: ${executable}`);
const runtime = {
  file: runtimeDescriptorFile,
  content: serializeRuntimeDescriptor({ node: process.execPath, electron: executable }),
};
const response = JSON.stringify({ version, files, readme: packageReadme, ...paths, executable, runtime });
// Windows PowerShell reads native command output using the console encoding.
console.log(response.replace(/[^\x00-\x7f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`));
