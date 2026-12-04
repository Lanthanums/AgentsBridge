import {
  readFileSync,
  statSync,
  fstatSync,
  openSync,
  readSync,
  closeSync,
} from "node:fs";
import { join, dirname, isAbsolute, parse, resolve } from "node:path";
import { createHash } from "node:crypto";
const cache = new Map();
const maxCachedEntries = 32;

function missingFile(error) {
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

function fileRevision(
  path,
  stat = statSync(path, { bigint: true, throwIfNoEntry: false }),
) {
  return (
    stat &&
    [path, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":")
  );
}

function enclosingPackage(entry) {
  let dir = dirname(entry);
  for (let i = 0; i < 4 && dir !== parse(dir).root; i++, dir = dirname(dir)) {
    const path = join(dir, "package.json");
    const revision = fileRevision(path);
    if (revision) return { path, revision };
  }
  return null;
}

function cliEntryFiles(entry) {
  const revision = fileRevision(entry);
  if (!revision) return null;
  const pkg = enclosingPackage(entry);
  const files = [{ path: entry, revision }];
  if (pkg) files.push(pkg);
  return files;
}

function revisions(files) {
  return files.map(({ revision }) => revision);
}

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
      try {
        if (fileRevision(path, fstatSync(fd, { bigint: true })) !== expected)
          return null;
        let size;
        while ((size = readSync(fd, buffer, 0, buffer.length, null)) > 0)
          hash.update(buffer.subarray(0, size));
        if (fileRevision(path, fstatSync(fd, { bigint: true })) !== expected)
          return null;
      } finally {
        closeSync(fd);
      }
    }
    // An update during the read invalidates the result, including a new enclosing manifest.
    const current = cliEntryFiles(entry);
    if (!current || JSON.stringify(revisions(current)) !== signature)
      return null;
    const fingerprint = hash.digest("hex");
    cache.set(entry, { signature, fingerprint });
    if (cache.size > maxCachedEntries) cache.delete(cache.keys().next().value);
    return fingerprint;
  } catch (error) {
    if (missingFile(error)) return null;
    throw error;
  }
}

export function beginCliProbe(kind, spec) {
  if (!spec?.available) throw new Error(`CLI_NOT_INSTALLED: ${kind}`);
  const fingerprint = cliFingerprint(spec);
  if (!fingerprint)
    throw new Error(`CLI_PROBE_FINGERPRINT_UNAVAILABLE: ${kind}`);
  return () => {
    if (cliFingerprint(spec) !== fingerprint)
      throw new Error(`CLI_CHANGED_DURING_PROBE: ${kind}`);
    return fingerprint;
  };
}

export function cliCapabilitiesPath(root) {
  return join(root, "assets", "cli-capabilities.json");
}

export function readCliCapabilities(root) {
  try {
    return JSON.parse(readFileSync(cliCapabilitiesPath(root), "utf8"));
  } catch (error) {
    if (missingFile(error)) return null;
    throw error;
  }
}

export function verifiedCapabilities(root, kind, spec) {
  let item = readCliCapabilities(root)?.agents?.[kind];
  if (!item) {
    if (!/^[a-z]+$/.test(kind)) return null;
    try {
      item = JSON.parse(readFileSync(join(root, "cli-verifications", kind + ".json"), "utf8"));
    } catch (error) {
      if (missingFile(error) || error instanceof SyntaxError) return null;
      throw error;
    }
  }
  if (!item?.verified || typeof item.fingerprint !== "string") return null;
  return cliFingerprint(spec) === item.fingerprint ? item : null;
}
