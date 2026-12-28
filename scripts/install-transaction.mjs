import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { contentSha256 } from "../src/bridge/content-digest.mjs";
import { publishFile, snapshotOutput } from "../src/bridge/file-publication.mjs";
import { artifactFiles, createArtifactStage, hashArtifactFiles, isSha256 } from "./artifact-files.mjs";
import { desktopReceipt, verifyDesktopPackage } from "./desktop-package.mjs";
import { publishVacantPath } from "./generated-directory.mjs";

/** @param {string} path */
function folder(path) {
  const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!current) return;
  if (!current.isDirectory() || !current.ino || relative(path, realpathSync.native(path)))
    throw new Error("Expected a regular installation directory: " + path);
  return [current.dev, current.ino, current.birthtimeNs].join("/");
}

/** @param {string} root */
function revision(root) {
  const identity = folder(root);
  if (!identity) return;
  const files = artifactFiles(root);
  for (const name of files) {
    if (lstatSync(join(root, name)).nlink !== 1)
      throw new Error("Unexpected hard link in the desktop installation: " + name);
  }
  const sha256 = hashArtifactFiles(root, files);
  if (identity !== folder(root) || !isDeepStrictEqual(files, artifactFiles(root)))
    throw new Error("Installation changed during inspection");
  return { identity, sha256 };
}

/** @param {string} root */
export function inspectInstallation(root) {
  const before = revision(root);
  if (!before) throw new Error("Existing installation missing: " + root);
  const managed = lstatSync(join(root, desktopReceipt), { throwIfNoEntry: false });
  if (managed) verifyDesktopPackage(root);
  return { managed: !!managed, files: artifactFiles(root), ...before };
}

/** @param {string} path */
function locations(path) {
  const root = resolve(path);
  const parent = dirname(root);
  if (root === parent || !folder(parent)) throw new Error("Invalid installation root");
  const prefix = join(parent, "." + basename(root) + ".install");
  return { root, parent, prefix, marker: prefix + ".json" };
}

/** @typedef {NonNullable<ReturnType<typeof revision>>} Revision */
/** @typedef {{version:1, id:string, root:string, parent:string, before:Revision, after:Revision}} Checkpoint */

/** @param {string} prefix @param {string} id */
function siblings(prefix, id) {
  return { previous: prefix + "-" + id + ".previous", candidate: prefix + "-" + id + ".next" };
}

/** @param {string} root @param {Revision} expected */
function assertRevision(root, expected) {
  if (!isDeepStrictEqual(revision(root), expected))
    throw new Error("INSTALL_RECOVERY_REQUIRED: unexpected contents or folder identity at " + root);
}

// A record never supplies paths for a rename. Derive both names from the
// caller's root and the checked transaction ID, including during recovery.
/** @param {string} path */
function checkpoint(path) {
  const { root, parent, prefix, marker } = locations(path);
  const entry = lstatSync(marker, { throwIfNoEntry: false });
  if (!entry) return;
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > 8192) throw new Error("Invalid install checkpoint");
  const source = snapshotOutput(marker);
  const { body, sha256 } = JSON.parse(source.bytes?.toString("utf8") ?? "");
  /** @type {Checkpoint} */
  const plan = JSON.parse(body);
  if (sha256 !== contentSha256(body) || plan.version !== 1 || plan.root !== root ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(plan.id) ||
      !isSha256(plan.before.sha256) || !isSha256(plan.after.sha256) ||
      plan.before.identity === plan.after.identity) throw new Error("Invalid install checkpoint");
  function verify() {
    source.assertCurrent();
    if (folder(parent) !== plan.parent) throw new Error("Installation parent changed");
  }
  verify();
  return {
    root, plan, ...siblings(prefix, plan.id), verify,
    clear() { verify(); unlinkSync(marker); },
  };
}

/** @param {string} path @param {boolean} [apply] */
export function recoverInstallation(path, apply = false) {
  const record = checkpoint(path);
  if (!record) return { status: "clear" };
  const { root, previous, candidate, plan, verify } = record;
  const current = revision(root);
  const backup = revision(previous);
  const staged = revision(candidate);
  const before = isDeepStrictEqual(current, plan.before);
  const after = isDeepStrictEqual(current, plan.after);
  const hasBackup = isDeepStrictEqual(backup, plan.before);
  const hasCandidate = isDeepStrictEqual(staged, plan.after);
  verify();
  const state = before && !backup && hasCandidate ? "original" :
    !current && hasBackup && hasCandidate ? "between-renames" :
    after && hasBackup && !staged ? "awaiting-check" : "blocked";
  if (!apply) return { status: state, root, previous, candidate };
  if (state === "blocked") throw new Error("INSTALL_RECOVERY_REQUIRED: conflicting files at " + root);
  if (state === "awaiting-check") {
    publishVacantPath(root, candidate, () => {
      verify();
      assertRevision(previous, plan.before);
      assertRevision(root, plan.after);
    });
  }
  if (state !== "original") {
    publishVacantPath(previous, root, () => {
      verify();
      assertRevision(candidate, plan.after);
      assertRevision(previous, plan.before);
    });
  }
  assertRevision(root, plan.before);
  record.clear();
  return { status: "restored", root, candidate };
}

/**
 * @param {string} path @param {string} source
 * @param {{legacyDigest?: string, testLaunch: (location: string) => Promise<void>,
 *   beforeSwitch: () => Promise<void>}} options
 */
export async function installDesktop(path, source, { legacyDigest, testLaunch, beforeSwitch }) {
  const { root, parent, prefix, marker } = locations(path);
  if (checkpoint(path)) throw new Error("INSTALL_RECOVERY_REQUIRED: " + marker);
  const { managed, identity, sha256 } = inspectInstallation(root);
  if (!managed && (!legacyDigest || sha256 !== legacyDigest))
    throw new Error("INSTALL_UNRECOGNIZED: review existing files and supply their exact legacy digest.");
  const pair = verifyDesktopPackage(source);
  const id = randomUUID();
  const { previous, candidate } = siblings(prefix, id);
  const owner = folder(parent);
  if (!owner) throw new Error("Missing installation parent");
  mkdirSync(candidate);
  const stage = createArtifactStage(candidate);
  stage.copyTree(source, "");
  stage.files();
  verifyDesktopPackage(candidate, pair);
  const after = revision(candidate);
  if (!after) throw new Error("Missing staged application");
  await testLaunch(candidate);
  stage.files();
  assertRevision(candidate, after);
  const before = { identity, sha256 };
  assertRevision(root, before);
  await beforeSwitch();
  if (folder(parent) !== owner) throw new Error("Installation parent changed");
  assertRevision(root, before);
  assertRevision(candidate, after);
  const body = JSON.stringify({ version: 1, id, root, parent: owner, before, after });
  const ensureRecord = publishFile(marker, JSON.stringify({ body, sha256: contentSha256(body) }),
    undefined, { expectedPrevious: null, mode: 0o600 });
  const record = checkpoint(path);
  ensureRecord();
  if (!record || record.plan.id !== id) throw new Error("Installation checkpoint changed");
  try {
    publishVacantPath(root, previous, () => {
      record.verify();
      assertRevision(candidate, after);
      assertRevision(root, before);
    });
    publishVacantPath(candidate, root, () => {
      record.verify();
      assertRevision(previous, before);
      assertRevision(candidate, after);
    });
    verifyDesktopPackage(root, pair);
    await testLaunch(root);
    assertRevision(previous, before);
    assertRevision(root, after);
    record.clear();
    return { ...pair, backup: previous, root };
  } catch (error) {
    try {
      record.verify();
      recoverInstallation(root, true);
    } catch (rollback) {
      throw new AggregateError([error, rollback], "INSTALL_RECOVERY_REQUIRED: " + marker);
    }
    throw error;
  }
}
