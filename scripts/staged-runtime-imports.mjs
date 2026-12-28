import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, posix, relative, resolve, sep } from "node:path";
import { build, buildSync } from "esbuild";
import ts from "typescript";
import { isSourceModule, sourceModuleFiles } from "./source-files.mjs";
import { literalText, member, operationInspector } from "./source-operations.mjs";
import { desktopPreloadFile } from "../src/bridge/runtime-descriptor.mjs";
import { bridgeDirectory, desktopBundle, isBuildSourcePath, isCopiedDesktopSource, stagedRuntimeFiles } from "./build-stamp.mjs";

/** @typedef {import("esbuild").Metafile["inputs"][string]["imports"][number]} RuntimeImport */
const bridgePrefix = `${bridgeDirectory}/`;
const desktopPrefix = `${desktopBundle.source}/`;
const desktopOutputPrefix = `${desktopBundle.output}/`;
export const preloadSource = desktopPrefix + desktopBundle.preload;
const ipcContract = desktopPrefix + "ipc-contract.mjs";

/** @param {string} file */
function stagedNodePath(file) {
  if (file.startsWith(bridgePrefix) || stagedRuntimeFiles.includes(file)) return file;
  if (file.startsWith(desktopPrefix)) {
    const source = file.slice(desktopPrefix.length);
    if (isCopiedDesktopSource(source)) return desktopOutputPrefix + source;
  }
  return undefined;
}

// ESM instances with queries and fragments share the same source owner.
// Only strip suffixes on local code. Keep package aliases and resource URLs.
/** @param {string} path @param {ReadonlySet<string>} [entries] */
function moduleSource(path, entries) {
  // A literal # is also valid in an enumerated filename.
  if (entries?.has(path)) return path;
  const suffix = path.search(/[?#]/);
  if (suffix < 1) return path;
  const file = path.slice(0, suffix);
  return isSourceModule(file) ? file : path;
}

/** @param {string} source @param {RuntimeImport} imported */
function isStagedImport(source, { path: dependency, external, original }) {
  if (external)
    return isBuiltin(dependency) || (dependency === "electron" && source.startsWith(desktopOutputPrefix));
  const target = stagedNodePath(dependency);
  if (!target) return false;
  if (original?.startsWith("#bridge/")) return target.startsWith(bridgePrefix);
  return !!original?.startsWith(".") && posix.join(posix.dirname(source), moduleSource(original)) === target;
}

/** @param {{path: string}} imported */
function preloadExternalProblem({ path }) {
  if (path !== "electron") return `Sandboxed desktop preload cannot load ${path}`;
  return undefined;
}

// The renderer cannot fall back to runtime resolution for the sandboxed
// preload. Bind the emitted bytes to the single declared entry and output.
/**
 * @param {string} root
 * @param {import("esbuild").BuildResult<{write: false, metafile: true}>} bundle
 */
export function preloadContents(root, { outputFiles, metafile }) {
  const [script] = outputFiles;
  const outputs = Object.entries(metafile.outputs);
  const [metadata] = outputs;
  const expected = join(root, desktopBundle.output, desktopPreloadFile);
  if (!script?.contents.length || outputFiles.length !== 1 || relative(expected, script.path) ||
      !metadata || outputs.length !== 1 || relative(expected, resolve(root, metadata[0])) ||
      metadata[1].entryPoint !== preloadSource)
    throw new Error("Sandboxed desktop preload must be a single script");
  const unsupported = metadata[1].imports.map(preloadExternalProblem).find(Boolean);
  if (unsupported) throw new Error(unsupported);
  return script.contents;
}

/** @param {string} file @param {RuntimeImport} imported */
export function stagedRuntimeImportProblem(file, imported) {
  const { path: dependency, original } = imported;
  const specifier = original ?? dependency;
  if (file.startsWith(desktopPrefix) && dependency.startsWith(bridgePrefix) &&
      !original?.startsWith("#bridge/"))
    return `Desktop bridge import must work from the staged package: ${file} -> ${specifier}`;
  const violation = `Staged runtime import: ${file} -> ${specifier}`;
  // Only the IPC contract is bundled alongside the sandboxed preload.
  if (file === preloadSource) {
    if (!imported.external) return dependency === ipcContract ? undefined : violation;
    const problem = preloadExternalProblem(imported);
    return problem && `${problem} (${violation})`;
  }
  if (file === ipcContract) return violation;
  if (!imported.external) {
    if (file.startsWith("native/") && dependency.startsWith("src/")) return violation;
    // Runtime modules cannot depend on tooling or the MCP composition root.
    if ((file.startsWith("src/") || file.startsWith("native/") || stagedRuntimeFiles.includes(file)) &&
        (dependency.startsWith("scripts/") || dependency === bridgePrefix + "mcp.mjs"))
      return violation;
  }
  const stagedFile = stagedNodePath(file);
  if (stagedFile && !isStagedImport(stagedFile, imported)) return violation;
  return undefined;
}

/** @satisfies {import("esbuild").BuildOptions} */
const graphOptions = {
  bundle: true,
  write: false,
  metafile: true,
  platform: "node",
  format: "esm",
  tsconfigRaw: {},
  jsx: "automatic",
};

// An external-looking alias can be an erased annotation or a real package
// import. Inspect this entry alone so imports of its dependencies cannot
// accidentally keep an erased name alive.
/** @param {string} file @param {string} contents */
export function emittedImports(file, contents) {
  const { metafile } = buildSync({
    stdin: { contents, sourcefile: file, loader: file.endsWith(".tsx") ? "tsx" : "ts" },
    ...graphOptions, external: ["*"], treeShaking: false,
  });
  return new Set(Object.values(metafile.outputs).flatMap((output) => output.imports.map(({ path }) => path)));
}

// esbuild omits import(variable) from its graph and may expand a computed
// relative path into an unbounded glob. Check known owners before bundling.
// Desktop QA helpers are identified by their runtime callers in the graph.
/**
 * @param {string} file
 * @param {{path?: string, loader?: "import" | "createRequire", builtins?: readonly string[]}} [options]
 */
export function checkRuntimeSpecifiers(file, { path = file, loader, builtins } = {}) {
  const source = ts.createSourceFile(file, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
  const operations = operationInspector(source);
  /** @param {ts.Node} node @param {string} reason */
  function reject(node, reason) {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    throw new Error(`${reason} runtime import: ${file}:${line + 1}:${character + 1}`);
  }
  /** @param {ts.Node} node */
  function inspect(node) {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      if (loader !== "import" && literalText(node.arguments[0]) === undefined) reject(node, "Computed");
    } else {
      // Alternate Node loaders can omit edges from the graph. Copied ESM
      // modules also have no CommonJS require at runtime.
      operations.inspect(node, (name, owner) => {
        if ((name === "require" && !owner) || (name === "resolve" && owner?.() === "require") ||
            (name === "createRequire" && loader !== "createRequire" && owner?.() === "module"))
          reject(node, "Indirect");
        if (name === "getBuiltinModule" && owner?.() === "process") {
          const target = ts.isCallExpression(node) && member(node.expression)?.name === name &&
            literalText(node.arguments[0]);
          if (!target || !builtins?.includes(target)) reject(node, "Indirect");
        }
      });
    }
    ts.forEachChild(node, inspect);
  }
  inspect(source);
}

// Use the same resolver and edge metadata for the package and the repository.
/** @param {string} root @param {readonly string[]} directories @param {readonly string[]} [files] */
export async function moduleInputs(root, directories, files = []) {
  const entryPoints = directories.flatMap(directory => sourceModuleFiles(join(root, directory)));
  for (const file of files) entryPoints.push(resolve(root, file));
  const entries = new Set();
  for (const path of entryPoints) {
    const file = relative(root, path).split(sep).join("/");
    entries.add(file);
    // Any dependency of a build input must itself be visible to the build stamp.
    if (isBuildSourcePath(file)) checkRuntimeSpecifiers(file, { path });
    else if (file.startsWith("integration/")) {
      // The DSH installer resolves YAML from the local harness, never from the bridge.
      const loader = file === "integration/dsh/install.mjs" ? "createRequire" : undefined;
      checkRuntimeSpecifiers(file, { path, loader });
    }
  }
  const { metafile } = await build({
    absWorkingDir: root,
    entryPoints,
    ...graphOptions,
    outdir: "dist",
    packages: "external",
    loader: { ".woff2": "file" },
  });
  /** @type {typeof metafile.inputs} */
  const sources = Object.create(null);
  for (const [id, input] of Object.entries(metafile.inputs)) {
    const file = moduleSource(id, entries);
    if (id !== file && Object.hasOwn(metafile.inputs, file)) continue;
    // Keep every original spelling for policy checks and diagnostics.
    sources[file] = {
      ...input,
      imports: input.imports.map(item => item.external ? item : { ...item, path: moduleSource(item.path, entries) }),
    };
  }
  return sources;
}

/** @param {string} root */
export async function verifyStagedRuntimeImports(root) {
  const inputs = await moduleInputs(root, ["src"], stagedRuntimeFiles);
  const problems = Object.entries(inputs).flatMap(([file, { imports }]) =>
    imports.map((imported) => stagedRuntimeImportProblem(file, imported)).filter(Boolean),
  );
  if (problems.length) throw new Error(problems.join("\n"));
}
