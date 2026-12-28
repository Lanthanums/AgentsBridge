import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { sourceModuleFiles } from "../../scripts/source-files.mjs";
import { projectRoot } from "../../src/bridge/discover.mjs";
import { nativeDirectory, nativeExecutable, nativeHelpers } from "../../src/bridge/native-helpers.mjs";
import { fixtureDirectory } from "./directory.mjs";

// Exercise the same module tree as the commands. Don't mirror their
// transitive imports in each test or copy local configuration and reports.
export function createProbeRoot({ jobHost = false } = {}) {
  const root = fixtureDirectory("ab-cli-probe-");
  for (const directory of ["src/bridge", "scripts", "native"]) {
    for (const source of sourceModuleFiles(join(projectRoot, directory))) {
      if (!source.endsWith(".mjs")) continue;
      const destination = join(root, relative(projectRoot, source));
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(source, destination);
    }
  }
  const profiles = "src/bridge/model-profiles.json";
  copyFileSync(join(projectRoot, profiles), join(root, profiles));
  if (jobHost) {
    mkdirSync(join(root, nativeDirectory), { recursive: true });
    const helper = nativeHelpers.jobHost;
    copyFileSync(nativeExecutable(projectRoot, helper), join(root, nativeDirectory, helper.legacyFile));
  }
  return root;
}
