import { readdirSync } from "node:fs";
import { join } from "node:path";

// Files selected outside module resolution use project-relative paths.
// Previews can target a project other than the current working directory.
export const rendererInputs = Object.freeze({
  entry: "src/ui/main.tsx",
  page: "src/ui/index.html",
  license: "src/ui/LICENSE-Reicon.txt",
});
export const avatarPreviewInputs = Object.freeze({
  entry: "src/ui/avatar-preview.tsx",
  page: "src/ui/avatar-preview.html",
});
export const referencePreviewEntry = "tests/fixtures/reference-preview.tsx";

// Desktop input uses the same driver IDs with a real or simulated runner.
export const desktopInputScripts = Object.freeze({
  "native-input-qa": "scripts/native-input-qa.ps1",
  "inspect-compact-window": "scripts/inspect-compact-window.ps1",
});

/** @param {string} name Native helper name from the build recipe. */
export function nativeFixtureSource(name) {
  return `tests/fixtures/${name}-win32.cs`;
}

/** @param {string} path */
export function isSourceModule(path) {
  return /\.[cm]?[jt]sx?$/.test(path);
}

/** @param {string} file Project-relative path with forward slashes. */
export function isTypeTest(file) {
  return file.startsWith("tests/") && file.endsWith(".types.ts");
}

/** @param {string} file */
export function isTestEntry(file) {
  return isTypeTest(file) || (file.startsWith("tests/") && file.endsWith(".test.mjs"));
}

// The dependency graph, source audits and isolated fixtures must see the
// same ordinary files. A directory named like a module is not an entry.
/** @param {string} directory */
export function sourceModuleFiles(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && isSourceModule(entry.name))
    .map(entry => join(entry.parentPath, entry.name));
}
