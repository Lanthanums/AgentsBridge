import { build } from "esbuild";
import { join, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { publishFile } from "../src/bridge/file-publication.mjs";
import { containsPath } from "../src/bridge/path-containment.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";
import {
  desktopPreloadFile, rendererBundle, runtimeDescriptorFile, serializeRuntimeDescriptor,
} from "../src/bridge/runtime-descriptor.mjs";
import { buildNative } from "./build-native.mjs";
import { createArtifactStage, directoryDigest } from "./artifact-files.mjs";
import {
  bridgeDirectory,
  buildSourceDigest,
  bundledDirectories,
  desktopBundle,
  isCopiedDesktopSource,
  stagedRuntimeDigests,
  writeBuildStamp,
} from "./build-stamp.mjs";
import { replaceGeneratedDirectory } from "./generated-directory.mjs";
import { rendererInputs } from "./source-files.mjs";
import { preloadContents, preloadSource, verifyStagedRuntimeImports } from "./staged-runtime-imports.mjs";

async function buildApplication() {
  const uiOutput = join(projectRoot, rendererBundle.directory);
  const desktopSource = join(projectRoot, desktopBundle.source);
  const preloadEntry = join(projectRoot, preloadSource);
  const preloadOutput = join(projectRoot, desktopBundle.output, desktopPreloadFile);
  const source = buildSourceDigest(projectRoot);
  await verifyStagedRuntimeImports(projectRoot);
  const [ui, preload] = await Promise.all([
    build({
      absWorkingDir: projectRoot,
      entryPoints: [rendererInputs.entry],
      outfile: join(uiOutput, rendererBundle.script),
      write: false,
      bundle: true,
      platform: "browser",
      format: "iife",
      minify: true,
      jsx: "automatic",
      tsconfigRaw: {},
      loader: { ".css": "css", ".woff2": "file" },
      assetNames: "fonts/[name]",
    }),
    build({
      absWorkingDir: projectRoot,
      entryPoints: [preloadEntry],
      outfile: preloadOutput,
      write: false,
      bundle: true,
      platform: "node",
      format: "cjs",
      tsconfigRaw: {},
      external: ["electron"],
      metafile: true,
    }),
  ]);

  const preloadBytes = preloadContents(projectRoot, preload);
  const native = buildNative(projectRoot);
  /** @type {Record<(typeof bundledDirectories)[number], (stage: ReturnType<typeof createArtifactStage>) => undefined>} */
  const populate = {
    [desktopBundle.output]: (stage) => {
      stage.copyTree(desktopSource, "", path => isCopiedDesktopSource(relative(desktopSource, path)));
      stage.write(desktopPreloadFile, preloadBytes);
    },
    [rendererBundle.directory]: (stage) => {
      for (const file of ui.outputFiles) {
        if (!containsPath(uiOutput, file.path) || !relative(uiOutput, file.path))
          throw new Error("Renderer output escapes its bundle directory");
        stage.write(relative(uiOutput, file.path).split(sep).join("/"), file.contents);
      }
      stage.copy(join(projectRoot, rendererInputs.page), rendererBundle.page);
      stage.copy(new URL("./LICENSE", import.meta.resolve("@fontsource-variable/geist")), "fonts/OFL-Geist.txt");
      stage.copy(join(projectRoot, rendererInputs.license), "LICENSE-Reicon.txt");
    },
  };
  const output = Object.fromEntries(bundledDirectories.map((directory) => [
    directory,
    replaceGeneratedDirectory(projectRoot, directory, (next) => {
      const stage = createArtifactStage(next);
      populate[directory](stage);
      return { stage, digest: stage.digest() };
    }, ({ stage, digest }) => {
      if (stage.digest() !== digest) throw new Error("Staged build changed: " + directory);
    }).digest,
  ]));
  output[bridgeDirectory] = directoryDigest(join(projectRoot, bridgeDirectory));
  Object.assign(output, stagedRuntimeDigests(projectRoot));
  publishFile(
    join(projectRoot, runtimeDescriptorFile),
    serializeRuntimeDescriptor({ node: process.execPath }),
  );
  writeBuildStamp(projectRoot, { source, output, native });
  console.log(
    "Built mesh bridge, native process container and collaboration note",
  );
}

if (isDirectRun(import.meta)) {
  parseArgs();
  await buildApplication();
}
