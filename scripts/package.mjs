import { lstatSync, readFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { readBundledReplay } from "./bundled-replay.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";
import {
  applicationAssets,
  defaultInstalledDesktopExecutable,
  installedDesktopExecutableName,
  desktopPreloadFile,
  rendererBundle,
  runtimeDescriptorFile,
  serializeRuntimeDescriptor,
} from "../src/bridge/runtime-descriptor.mjs";
import { readAppManifest } from "../src/bridge/version.mjs";
import {
  desktopBundle,
  stagedBuildDirectories,
  stagedRuntimeFiles,
  verifyBuildStamp,
  verifyStagedBuild,
} from "./build-stamp.mjs";
import { replaceGeneratedDirectory } from "./generated-directory.mjs";
import { packageReadme, stagedAppDirectory, writePackageIntegrity } from "./package-integrity.mjs";
import { createArtifactStage } from "./artifact-files.mjs";
import { desktopReleaseBuild } from "./release-native.mjs";
import { packageDesktop } from "./desktop-package.mjs";
import { copyAssets } from "./asset-publication.mjs";

const governanceDocs = join(projectRoot, "docs/governance");

/** @param {string} path */
function includeResource(path) {
  return path !== governanceDocs && extname(path) !== ".map" && basename(path) !== "main.cjs";
}

/** @param {string} staged */
function verifyDesktopFiles(staged) {
  readBundledReplay(staged);
  for (const name of [applicationAssets.iconPng, applicationAssets.iconIco]) {
    const file = lstatSync(join(staged, "assets", name), { throwIfNoEntry: false });
    if (!file?.isFile() || !file.size)
      throw new Error(`Missing or empty application icon: ${name}. Run npm run generate:icon.`);
  }
  for (const path of [
    join(desktopBundle.output, desktopPreloadFile),
    join(rendererBundle.directory, rendererBundle.page),
    join(rendererBundle.directory, rendererBundle.script),
    join(rendererBundle.directory, rendererBundle.style),
    packageReadme,
  ]) {
    const entry = lstatSync(join(staged, path), { throwIfNoEntry: false });
    if (!entry?.isFile() || !entry.size)
      throw new Error(`Desktop build missing or empty: ${path}. Run npm run build.`);
  }
}

/** @param {boolean} desktop @param {string | undefined} installRoot @param {string | undefined} expectedNative */
function packageApplication(desktop, installRoot, expectedNative) {
  const installed = installRoot ? resolve(installRoot, installedDesktopExecutableName)
    : defaultInstalledDesktopExecutable(process.env.LOCALAPPDATA);
  const release = desktop ? desktopReleaseBuild(projectRoot, expectedNative) : undefined;
  const stamp = release?.stamp ?? verifyBuildStamp(projectRoot);
  const manifest = readAppManifest();
  replaceGeneratedDirectory(projectRoot, stagedAppDirectory, (next) => {
    const stage = createArtifactStage(next);
    for (const directory of stagedBuildDirectories)
      stage.copyTree(join(projectRoot, directory), directory);
    copyAssets(projectRoot, stage, includeResource);
    for (const [name, bytes] of readBundledReplay(projectRoot).files) stage.write(name, bytes);
    stage.copyTree(join(projectRoot, "docs"), "docs", includeResource);

    for (const file of Object.keys(stamp.native))
      stage.copy(join(release?.nativeRoot ?? projectRoot, file), file);
    for (const file of stagedRuntimeFiles) stage.copy(join(projectRoot, file), file);
    stage.write("package.json", JSON.stringify(manifest, null, 2));
    stage.write(runtimeDescriptorFile, serializeRuntimeDescriptor({ node: process.execPath, electron: installed }));
    // Keep bundled manuals offline. Developer guides and installers
    // live only in the source release at the matching tag.
    const guide = readFileSync(join(projectRoot, "README.md"), "utf8");
    const source = "https://github.com/Lanthanums/AgentsBridge/blob/v" + manifest.version + "/";
    stage.write(packageReadme, guide.replace(
      /\]\((?=README\.en\.md\)|docs\/governance\/|integration\/)/g, "](" + source,
    ));
    verifyDesktopFiles(next);
    verifyStagedBuild(projectRoot, next, stamp);
    return writePackageIntegrity(stage);
  }, check => check());

  console.log(
    JSON.stringify(
      {
        app: join(projectRoot, stagedAppDirectory),
        ...(release ? { ...packageDesktop(projectRoot, stamp), native_sha256: release.sha256 }
          : { uses_existing_electron: installed }),
        dependencies: "No npm runtime packages required in staged app",
      },
      null,
      2,
    ),
  );
}

if (isDirectRun(import.meta)) {
  const { values } = parseArgs({ options: {
    desktop: { type: "boolean" }, "install-root": { type: "string" }, "native-sha256": { type: "string" },
  } });
  if (values["native-sha256"] !== undefined && !values.desktop)
    throw new Error("--native-sha256 requires a desktop package");
  if (values["install-root"] !== undefined && (!values.desktop || !values["install-root"].trim()))
    throw new Error("--install-root requires a desktop package and a nonempty path");
  packageApplication(!!values.desktop, values["install-root"], values["native-sha256"]);
}
