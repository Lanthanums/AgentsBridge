import { isWorkerKind } from "./agents.mjs";
import { setWithFifoLimit } from "./fifo-map.mjs";
import { readFilePrefix } from "./artifact-files.mjs";
import { isErrorInstance, isMissingPath, withSyncCleanup } from "./system-errors.mjs";
import { applicationAssets } from "./runtime-descriptor.mjs";
import { unavailableCliError } from "./discover.mjs";
import { isJsonObject } from "./json-object.mjs";
import {
  readFileSync,
  statSync,
  fstatSync,
  openSync,
  closeSync,
} from "node:fs";
import { join, dirname, isAbsolute, parse, resolve } from "node:path";
import { createHash } from "node:crypto";
/**
 * @typedef {import("./discover.mjs").CliSpec} CliSpec
 * @typedef {{ path: string, revision: string }} CliFile
 * @typedef {{ verified: true, fingerprint: string } & Record<string, unknown>} VerificationClaim
 */

/** @type {Map<string, {signature: string, fingerprint: string}>} */
const cache = new Map();
const maxCachedEntries = 32;

/**
 * @param {string} path
 * @param {import("node:fs").BigIntStats} [stat]
 */
function fileRevision(
  path,
  stat = statSync(path, { bigint: true, throwIfNoEntry: false }),
) {
  return (
    stat &&
    [path, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":")
  );
}

/** @param {string} entry */
function enclosingPackage(entry) {
  let dir = dirname(entry);
  for (let i = 0; i < 4 && dir !== parse(dir).root; i++, dir = dirname(dir)) {
    const path = join(dir, "package.json");
    const revision = fileRevision(path);
    if (revision) return { path, revision };
  }
  return null;
}

// Use the same enclosing package as the fingerprint. A workspace manifest
// surrounding a custom launcher is not evidence of the SDK it uses.
/**
 * @param {string} entry
 * @param {string} expectedName
 */
export function cliPackageRoot(entry, expectedName) {
  try {
    const pkg = enclosingPackage(entry);
    if (!pkg) return null;
    const manifest = JSON.parse(readFileSync(pkg.path, "utf8"));
    return manifest?.name === expectedName ? dirname(pkg.path) : null;
  } catch (error) {
    if (isMissingPath(error) || isErrorInstance(error, SyntaxError)) return null;
    throw error;
  }
}

/** @param {string} entry */
function cliEntryFiles(entry) {
  const revision = fileRevision(entry);
  if (!revision) return null;
  const pkg = enclosingPackage(entry);
  const files = [{ path: entry, revision }];
  if (pkg) files.push(pkg);
  return files;
}

/** @param {CliFile[]} files */
function revisions(files) {
  return files.map(({ revision }) => revision);
}

/** @param {CliSpec} spec */
export function cliInstallationRevision(spec, cwd = process.cwd()) {
  const { command, args } = spec;
  // A relative command may be looked up by the process launcher.
  if (!command || !isAbsolute(command)) return null;
  const entry = args?.[0] || command;
  if (!isAbsolute(entry) && typeof cwd !== "string") return null;
  const entryPath = isAbsolute(entry) ? entry : resolve(cwd, entry);
  try {
    const files = cliEntryFiles(entryPath);
    if (!files) return null;
    const version = revisions(files);
    if (entryPath !== command) {
      const launcher = fileRevision(command);
      if (!launcher) return null;
      version.push(launcher);
    }
    return JSON.stringify(version);
  } catch {
    // Installation metadata is optional evidence for sharing a catalog probe.
    return null;
  }
}

/** @param {CliSpec} spec */
export function cliFingerprint(spec) {
  const entry = spec.args?.[0] || spec.command;
  if (!entry) return null;
  try {
    const files = cliEntryFiles(entry);
    if (!files) return null;
    const signature = JSON.stringify(revisions(files));
    const cached = cache.get(entry);
    if (cached?.signature === signature) return cached.fingerprint;

    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (const { path, revision: expected } of files) {
      const fd = openSync(path, "r");
      const stable = withSyncCleanup(() => {
        const opened = fstatSync(fd, { bigint: true });
        if (fileRevision(path, opened) !== expected || !opened.isFile()) return false;
        return readFilePrefix(fd, Number(opened.size), buffer, chunk => { hash.update(chunk); }) &&
          fileRevision(path, fstatSync(fd, { bigint: true })) === expected;
      }, () => { closeSync(fd); });
      if (!stable) return null;
    }
    // An update during the read invalidates the result, including a new enclosing manifest.
    const current = cliEntryFiles(entry);
    if (!current || JSON.stringify(revisions(current)) !== signature)
      return null;
    const fingerprint = hash.digest("hex");
    setWithFifoLimit(cache, entry, { signature, fingerprint }, maxCachedEntries);
    return fingerprint;
  } catch (error) {
    if (isMissingPath(error)) return null;
    throw error;
  }
}

/** @param {string} kind */
export function changedCliError(kind) {
  return new Error(`CLI_CHANGED_DURING_PROBE: ${kind}`);
}

/**
 * @param {string} kind
 * @param {CliSpec | undefined} spec
 */
export function beginCliProbe(kind, spec) {
  if (spec?.available !== true) throw unavailableCliError(kind);
  const fingerprint = cliFingerprint(spec);
  if (!fingerprint)
    throw new Error(`CLI_PROBE_FINGERPRINT_UNAVAILABLE: ${kind}`);
  return () => {
    if (cliFingerprint(spec) !== fingerprint)
      throw changedCliError(kind);
    return fingerprint;
  };
}

/** @param {string} root */
export function cliCapabilitiesPath(root) {
  return join(root, "assets", applicationAssets.cliCapabilities);
}

/**
 * @param {string} root
 * @param {{forUpdate?: boolean}} [options]
 * @returns {({agents?: Record<string, unknown>} & Record<string, unknown>) | null}
 */
export function readCliCapabilities(root, { forUpdate = false } = {}) {
  try {
    /** @type {unknown} */
    const manifest = JSON.parse(readFileSync(cliCapabilitiesPath(root), "utf8"));
    // An invalid shape grants no capability. A writer must also distinguish
    // this case from a missing file so it never overwrites existing evidence.
    if (!isJsonObject(manifest) || ("agents" in manifest && !isJsonObject(manifest.agents))) {
      if (forUpdate) throw new Error("INVALID_CLI_CAPABILITY_MANIFEST");
      return null;
    }
    return manifest;
  } catch (error) {
    if (isMissingPath(error)) return null;
    throw error;
  }
}

// Legacy records can lack a timestamp. A claim still needs a literal true
// and a fingerprint, and launch must independently match the current CLI.
/**
 * @param {unknown} item
 * @returns {item is VerificationClaim}
 */
export function hasVerificationClaim(item) {
  return isJsonObject(item) && Object.hasOwn(item, "verified") && item.verified === true &&
    Object.hasOwn(item, "fingerprint") && typeof item.fingerprint === "string" && item.fingerprint.trim().length > 0;
}

/**
 * @param {string} root
 * @param {string} kind
 * @param {CliSpec} spec
 */
export function verifiedCapabilities(root, kind, spec) {
  if (!isWorkerKind(kind)) return null;
  const agents = readCliCapabilities(root)?.agents;
  let item = agents?.[kind];
  // A modern record, even an explicit rejection, supersedes a v1 proof.
  // Older clients used one file per installation. Never write that format.
  if (!agents || !Object.hasOwn(agents, kind)) {
    try {
      item = JSON.parse(readFileSync(join(root, "cli-verifications", kind + ".json"), "utf8"));
    } catch (error) {
      if (isMissingPath(error) || error instanceof SyntaxError) return null;
      throw error;
    }
  }
  if (!hasVerificationClaim(item)) return null;
  return cliFingerprint(spec) === item.fingerprint ? item : null;
}
