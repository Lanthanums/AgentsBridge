import { readdirSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, posix } from "node:path";
import { build } from "esbuild";
import { bridgeDirectory, desktopBundle, stagedRuntimeFiles } from "./build-stamp.mjs";

const bridgePrefix = `${bridgeDirectory}/`;
const desktopPrefix = `${desktopBundle.source}/`;
const desktopOutputPrefix = `${desktopBundle.output}/`;
const preloadSource = desktopPrefix + desktopBundle.preload;

function stagedNodePath(file) {
  if (file.startsWith(bridgePrefix) || stagedRuntimeFiles.includes(file)) return file;
  if (file !== preloadSource && file.startsWith(desktopPrefix))
    return desktopOutputPrefix + file.slice(desktopPrefix.length);
}

function isStagedImport(source, { path: dependency, external, original }) {
  if (external)
    return isBuiltin(dependency) || (dependency === "electron" && source.startsWith(desktopOutputPrefix));
  const target = stagedNodePath(dependency);
  if (!target) return false;
  if (original?.startsWith("#bridge/")) return target.startsWith(bridgePrefix);
  return original?.startsWith(".") && posix.join(posix.dirname(source), original) === target;
}

export function stagedRuntimeImportProblem(file, imported) {
  const { path: dependency, original } = imported;
  const specifier = original ?? dependency;
  if (file.startsWith(desktopPrefix) && dependency.startsWith(bridgePrefix) &&
      !original?.startsWith("#bridge/"))
    return `Desktop bridge import must work from the staged package: ${file} -> ${specifier}`;
  // CLI entry points execute on import, including when bundled into the preload.
  if (!imported.external && dependency.startsWith("scripts/") &&
      (file.startsWith("src/") || file.startsWith("native/")))
    return `Staged runtime import: ${file} -> ${specifier}`;
  const stagedFile = stagedNodePath(file);
  if (stagedFile && !isStagedImport(stagedFile, imported))
    return `Staged runtime import: ${file} -> ${specifier}`;
}

export async function verifyStagedRuntimeImports(root) {
  const entryPoints = [bridgeDirectory, desktopBundle.source].flatMap((directory) =>
    readdirSync(join(root, directory), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.[cm]?js$/.test(entry.name))
      .map((entry) => join(entry.parentPath, entry.name)),
  );
  const { metafile } = await build({
    absWorkingDir: root,
    entryPoints: [...entryPoints, ...stagedRuntimeFiles],
    bundle: true,
    write: false,
    metafile: true,
    outdir: "dist",
    platform: "node",
    format: "esm",
    packages: "external",
    tsconfigRaw: {},
  });
  const problems = Object.entries(metafile.inputs).flatMap(([file, { imports }]) =>
    imports.map((imported) => stagedRuntimeImportProblem(file, imported)).filter(Boolean),
  );
  if (problems.length) throw new Error(problems.join("\n"));
}
