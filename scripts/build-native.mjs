import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import {
  nativeDirectory,
  nativeHelpers,
  parseNativeManifest,
  readNativeManifest,
} from "../src/bridge/native-helpers.mjs";
import { publishFile } from "../src/bridge/file-publication.mjs";

const helpers = Object.values(nativeHelpers);
const compilerFlags = ["/nologo", "/optimize+", "/target:exe"];
const digest = (contents) => createHash("sha256").update(contents).digest("hex");
const executableName = (helper, hash) => `${helper.name}-${hash}.exe`;

function fileDigest(path) {
  try {
    return digest(readFileSync(path));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

function compilerRecipe(compiler) {
  return digest(JSON.stringify([
    compilerFlags,
    digest(readFileSync(compiler)),
    fileDigest(join(dirname(compiler), "csc.rsp")),
    fileDigest(`${compiler}.config`),
  ]));
}

function compileHelper(compiler, output, helper, contents) {
  const scratch = mkdtempSync(join(output, ".compile-"));
  const source = join(scratch, `${helper.name}.cs`);
  const pending = join(scratch, `${helper.name}.exe`);
  try {
    writeFileSync(source, contents);
    execFileSync(compiler, [...compilerFlags, `/out:${pending}`, source], {
      cwd: scratch, stdio: "inherit", windowsHide: true,
    });
    return readFileSync(pending);
  } finally {
    rmSync(source, { force: true });
    rmSync(pending, { force: true });
    rmdirSync(scratch);
  }
}

function reuseHelper(root, helper, buildSha256) {
  try {
    const { file, binarySha256, buildSha256: cachedBuild } = readNativeManifest(root, helper);
    if (cachedBuild === buildSha256 &&
        /^[a-f0-9]{64}$/.test(binarySha256) &&
        file === executableName(helper, binarySha256) &&
        fileDigest(join(root, nativeDirectory, file)) === binarySha256)
      return { file, binarySha256 };
  } catch {
    // The cache is optional. Compilation will report any failure to replace it.
  }
  return null;
}

function publishHelper(compiler, output, helper, source) {
  const binary = compileHelper(compiler, output, helper, source);
  const binarySha256 = digest(binary);
  const file = executableName(helper, binarySha256);
  const target = join(output, file);
  if (fileDigest(target) !== binarySha256) {
    try {
      publishFile(target, binary);
    } catch (error) {
      if (fileDigest(target) !== binarySha256) throw error;
    }
  }
  return { file, binarySha256 };
}

export function buildNative(root) {
  if (process.platform !== "win32") return {};
  const output = join(root, nativeDirectory);
  const compiler = join(
    process.env.SystemRoot,
    "Microsoft.NET/Framework64/v4.0.30319/csc.exe",
  );
  const recipe = compilerRecipe(compiler);
  mkdirSync(output, { recursive: true });
  const compiled = helpers.map((helper) => {
    const source = readFileSync(join(root, "native", `${helper.name}.cs`));
    const buildSha256 = createHash("sha256").update(recipe).update(source).digest("hex");
    const { file, binarySha256 } = reuseHelper(root, helper, buildSha256) ??
      publishHelper(compiler, output, helper, source);
    const contents = JSON.stringify({
      file, sha256: digest(source).slice(0, 12), buildSha256, binarySha256,
    });
    return { manifest: `${nativeDirectory}/${helper.manifest}`, file, binarySha256, contents };
  });
  if (compilerRecipe(compiler) !== recipe)
    throw new Error("Native compiler inputs changed during the build. Run npm run build again.");
  const files = {};
  for (const { manifest, file, binarySha256, contents } of compiled) {
    publishFile(join(root, manifest), contents);
    files[manifest] = digest(contents);
    files[`${nativeDirectory}/${file}`] = binarySha256;
  }
  return files;
}

export function verifyNativeBuild(root, files) {
  const expectedCount = process.platform === "win32" ? helpers.length * 2 : 0;
  if (!files || Object.keys(files).length !== expectedCount)
    throw new Error("Native build record is incomplete. Run npm run build.");
  if (!expectedCount) return;
  function readVerified(path) {
    const contents = readFileSync(join(root, path));
    if (!Object.hasOwn(files, path) || digest(contents) !== files[path])
      throw new Error(`Native build output changed: ${path}. Run npm run build.`);
    return contents;
  }
  for (const helper of helpers) {
    const manifest = `${nativeDirectory}/${helper.manifest}`;
    const { file, binarySha256 } = parseNativeManifest(readVerified(manifest), helper);
    if (file !== executableName(helper, binarySha256) ||
        files[`${nativeDirectory}/${file}`] !== binarySha256)
      throw new Error(`Native build output changed: ${manifest}. Run npm run build.`);
    readVerified(`${nativeDirectory}/${file}`);
  }
}
