import { hasErrorCode, withSyncCleanup } from "../src/bridge/system-errors.mjs";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  nativeDirectory,
  nativeHelpers,
  parseNativeManifest,
  readNativeManifest,
} from "../src/bridge/native-helpers.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { isSha256 } from "./artifact-files.mjs";
import { ensureGeneratedDirectory } from "./generated-directory.mjs";
import { createTemporaryDirectory } from "./temporary-directory.mjs";
import { publishFile } from "../src/bridge/file-publication.mjs";

/** @typedef {import("../src/bridge/native-helpers.mjs").NativeHelper} NativeHelper */
export const nativeBuildInputs = Object.freeze(Object.values(nativeHelpers).map(helper =>
  Object.freeze({ helper, path: `native/${helper.name}.cs` }),
));
/** @typedef {(typeof nativeBuildInputs)[number]} NativeInput */

const compilerFlags = ["/nologo", "/optimize+", "/target:exe"];
/** @param {string | Buffer} contents */
const digest = (contents) => createHash("sha256").update(contents).digest("hex");
/** @param {NativeHelper} helper @param {string} hash */
const executableName = (helper, hash) => `${helper.name}-${hash}.exe`;

/** @param {string} path */
function fileDigest(path) {
  try {
    return digest(readFileSync(path));
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) throw error;
    return null;
  }
}

/** @param {string} compiler */
function compilerRecipe(compiler) {
  return digest(JSON.stringify([
    compilerFlags,
    digest(readFileSync(compiler)),
    fileDigest(join(dirname(compiler), "csc.rsp")),
    fileDigest(`${compiler}.config`),
  ]));
}

/** @param {string} path */
function readNativeBinary(path) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry?.isFile()) return;
  const bytes = readFileSync(path);
  return bytes.length ? bytes : undefined;
}

/** @param {string} path @param {string} expected */
function matchesBinary(path, expected) {
  const binary = readNativeBinary(path);
  return binary !== undefined && digest(binary) === expected;
}

/** @param {NativeHelper} helper @param {ReturnType<typeof parseNativeManifest>} manifest */
function compiledBinary(helper, { file, binarySha256 }) {
  if (!isSha256(binarySha256) || file !== executableName(helper, binarySha256))
    throw new Error(`Native build output changed: ${helper.manifest}. Run npm run build.`);
  return { file, binarySha256 };
}

/** @param {string} compiler @param {string} output @param {NativeInput} input @param {Buffer} contents */
function compileHelper(compiler, output, { helper, path }, contents) {
  const scratch = createTemporaryDirectory(".compile-", { parent: output });
  const pending = join(scratch.path, `${helper.name}.exe`);
  return withSyncCleanup(() => {
    const source = scratch.stageInput(basename(path), contents);
    source.verify();
    execFileSync(compiler, [...compilerFlags, `/out:${pending}`, source.path], {
      cwd: scratch.path, stdio: "inherit", windowsHide: true,
    });
    source.verify();
    const bytes = readNativeBinary(pending);
    if (!bytes) throw new Error(`Invalid native compiler output: ${pending}`);
    return bytes;
  }, scratch.remove);
}

/** @param {string} root @param {NativeHelper} helper @param {string} buildSha256 */
function reuseHelper(root, helper, buildSha256) {
  try {
    const manifest = readNativeManifest(root, helper);
    if (manifest.buildSha256 !== buildSha256) return null;
    const binary = compiledBinary(helper, manifest);
    if (matchesBinary(join(root, nativeDirectory, binary.file), binary.binarySha256)) return binary;
  } catch {
    // The cache is optional. Compilation will report any failure to replace it.
  }
  return null;
}

/** @param {string} compiler @param {ReturnType<typeof ensureGeneratedDirectory>} output @param {NativeInput} input @param {Buffer} source */
function publishHelper(compiler, output, input, source) {
  const { helper } = input;
  output.assertCurrent();
  const binary = compileHelper(compiler, output.path, input, source);
  output.assertCurrent();
  const binarySha256 = digest(binary);
  const file = executableName(helper, binarySha256);
  const target = join(output.path, file);
  if (!matchesBinary(target, binarySha256)) {
    try {
      publishFile(target, binary, undefined, { checkOutput: output.assertCurrent });
    } catch (error) {
      output.assertCurrent();
      if (!matchesBinary(target, binarySha256)) throw error;
    }
  }
  return { file, binarySha256 };
}

/** @param {string} root @returns {Record<string, string>} */
export function buildNative(root) {
  if (process.platform !== "win32") return {};
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot))
    throw new Error("Native compilation requires an absolute SystemRoot.");
  const compiler = join(
    systemRoot,
    "Microsoft.NET/Framework64/v4.0.30319/csc.exe",
  );
  const recipe = compilerRecipe(compiler);
  const output = ensureGeneratedDirectory(root, nativeDirectory);
  const compiled = nativeBuildInputs.map((input) => {
    const { helper, path } = input;
    output.assertCurrent();
    const source = readFileSync(join(root, path));
    const buildSha256 = createHash("sha256").update(recipe).update(source).digest("hex");
    const { file, binarySha256 } = reuseHelper(root, helper, buildSha256) ??
      publishHelper(compiler, output, input, source);
    const contents = JSON.stringify({
      file, sha256: digest(source).slice(0, 12), buildSha256, binarySha256,
    });
    return { manifest: `${nativeDirectory}/${helper.manifest}`, file, binarySha256, contents };
  });
  if (compilerRecipe(compiler) !== recipe)
    throw new Error("Native compiler inputs changed during the build. Run npm run build again.");
  /** @type {Record<string, string>} */
  const files = {};
  for (const { manifest, file, binarySha256, contents } of compiled) {
    publishFile(join(root, manifest), contents, undefined, { checkOutput: output.assertCurrent });
    files[manifest] = digest(contents);
    files[`${nativeDirectory}/${file}`] = binarySha256;
  }
  output.assertCurrent();
  return files;
}

/**
 * @param {string} root
 * @param {unknown} files
 * @returns {asserts files is Record<string, string>}
 */
export function verifyNativeBuild(root, files) {
  const expectedCount = process.platform === "win32" ? nativeBuildInputs.length * 2 : 0;
  if (!isJsonObject(files) || Object.keys(files).length !== expectedCount || !Object.values(files).every(isSha256))
    throw new Error("Native build record is incomplete. Run npm run build.");
  if (!expectedCount) return;
  for (const { helper } of nativeBuildInputs) {
    const manifest = `${nativeDirectory}/${helper.manifest}`;
    const contents = readFileSync(join(root, manifest));
    if (!Object.hasOwn(files, manifest) || digest(contents) !== files[manifest])
      throw new Error(`Native build output changed: ${manifest}. Run npm run build.`);
    const { file, binarySha256 } = compiledBinary(helper, parseNativeManifest(contents.toString("utf8"), helper));
    const executable = `${nativeDirectory}/${file}`;
    if (!Object.hasOwn(files, executable) || files[executable] !== binarySha256 ||
        !matchesBinary(join(root, executable), binarySha256))
      throw new Error(`Native build output changed: ${executable}. Run npm run build.`);
  }
}
