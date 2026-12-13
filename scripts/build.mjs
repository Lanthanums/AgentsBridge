import { build } from "esbuild";
import { mkdirSync, copyFileSync, cpSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { projectRoot } from "../src/bridge/discover.mjs";
import { runtimeDescriptorFile, serializeRuntimeDescriptor } from "../src/bridge/runtime-descriptor.mjs";
import { buildNative } from "./build-native.mjs";
import { directoryDigest } from "./artifact-files.mjs";
import {
  bridgeDirectory,
  buildSourceDigest,
  bundledDirectories,
  desktopBundle,
  stagedRuntimeDigests,
  writeBuildStamp,
} from "./build-stamp.mjs";
import { replaceGeneratedDirectory } from "./generated-directory.mjs";
import { verifyStagedRuntimeImports } from "./staged-runtime-imports.mjs";

const uiOutput = join(projectRoot, "dist/ui");
const preloadEntry = join(projectRoot, desktopBundle.source, desktopBundle.preload);
const preloadOutput = join(projectRoot, desktopBundle.output, "preload.cjs");
const source = buildSourceDigest(projectRoot);
const [ui, preload] = await Promise.all([
  build({
    absWorkingDir: projectRoot,
    entryPoints: ["src/ui/main.tsx"],
    outfile: join(uiOutput, "app.js"),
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
  verifyStagedRuntimeImports(projectRoot),
]);

const [preloadScript, ...additionalPreloadFiles] = preload.outputFiles;
if (!preloadScript || additionalPreloadFiles.length || relative(preloadOutput, preloadScript.path))
  throw new Error("Sandboxed desktop preload must be a single script");
const [preloadMetadata] = Object.values(preload.metafile.outputs);
const unsupported = preloadMetadata.imports.find(({ path }) => path !== "electron");
if (unsupported) throw new Error(`Sandboxed desktop preload cannot load ${unsupported.path}`);

const native = buildNative(projectRoot);
const populate = {
  [desktopBundle.output]: (next) => {
    cpSync(join(projectRoot, desktopBundle.source), next, {
      recursive: true,
      filter: (path) => path !== preloadEntry,
    });
    writeFileSync(join(next, "preload.cjs"), preloadScript.contents);
  },
  "dist/ui": (next) => {
    for (const file of ui.outputFiles) {
      const target = join(next, relative(uiOutput, file.path));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.contents);
    }
    copyFileSync(join(projectRoot, "src/ui/index.html"), join(next, "index.html"));
    copyFileSync(
      new URL("./LICENSE", import.meta.resolve("@fontsource-variable/geist")),
      join(next, "fonts/OFL-Geist.txt"),
    );
    copyFileSync(join(projectRoot, "src/ui/LICENSE-Reicon.txt"), join(next, "LICENSE-Reicon.txt"));
  },
};
const output = Object.fromEntries(bundledDirectories.map((directory) => [
  directory,
  replaceGeneratedDirectory(projectRoot, directory, (next) => {
    populate[directory](next);
    return directoryDigest(next);
  }),
]));
output[bridgeDirectory] = directoryDigest(join(projectRoot, bridgeDirectory));
Object.assign(output, stagedRuntimeDigests(projectRoot));
writeFileSync(
  join(projectRoot, runtimeDescriptorFile),
  serializeRuntimeDescriptor({ node: process.execPath }),
);
writeBuildStamp(projectRoot, { source, output, native });
console.log(
  "Built mesh bridge, native process container and collaboration note",
);
