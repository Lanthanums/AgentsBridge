import {
  mkdirSync,
  cpSync,
  copyFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { projectRoot } from "../src/bridge/discover.mjs";
import {
  defaultInstalledDesktopExecutable,
  runtimeDescriptorFile,
  serializeRuntimeDescriptor,
} from "../src/bridge/runtime-descriptor.mjs";
import { readAppManifest } from "../src/bridge/version.mjs";
import {
  stagedBuildDirectories,
  stagedRuntimeFiles,
  verifyBuildStamp,
  verifyStagedBuild,
} from "./build-stamp.mjs";
import { replaceGeneratedDirectory } from "./generated-directory.mjs";
import { packageReadme, stagedAppDirectory, writePackageIntegrity } from "./package-integrity.mjs";
import { cliCapabilitiesPendingName } from "./publish-cli-capabilities.mjs";

const governanceDocs = join(projectRoot, "docs/governance");
const capabilityPending = join(
  projectRoot,
  "assets",
  cliCapabilitiesPendingName,
);
const installed = defaultInstalledDesktopExecutable(process.env.LOCALAPPDATA);
const stamp = verifyBuildStamp(projectRoot);
const manifest = readAppManifest();
for (const path of [
  "dist/ui/index.html",
  "dist/ui/app.js",
  "dist/ui/app.css",
])
  if (!existsSync(join(projectRoot, path)))
    throw new Error(`Desktop build missing: ${path}. Run npm run build.`);

replaceGeneratedDirectory(projectRoot, stagedAppDirectory, (next) => {
  for (const directory of stagedBuildDirectories)
    cpSync(join(projectRoot, directory), join(next, directory), {
      recursive: true,
    });
  for (const dir of ["assets", "fixtures", "docs"])
    cpSync(join(projectRoot, dir), join(next, dir), {
      recursive: true,
      filter: (path) =>
        path !== governanceDocs &&
        path !== capabilityPending &&
        extname(path) !== ".map" &&
        basename(path) !== "main.cjs",
    });

  for (const file of [...Object.keys(stamp.native), ...stagedRuntimeFiles]) {
    const target = join(next, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(projectRoot, file), target);
  }
  writeFileSync(join(next, "package.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(
    join(next, runtimeDescriptorFile),
    serializeRuntimeDescriptor({ node: process.execPath, electron: installed }),
  );
  if (existsSync(join(projectRoot, "README.md")))
    copyFileSync(join(projectRoot, "README.md"), join(next, packageReadme));
  verifyStagedBuild(projectRoot, next, stamp);
  writePackageIntegrity(next);
});

console.log(
  JSON.stringify(
    {
      app: join(projectRoot, stagedAppDirectory),
      uses_existing_electron: installed,
      dependencies: "No npm runtime packages required in staged app",
    },
    null,
    2,
  ),
);
