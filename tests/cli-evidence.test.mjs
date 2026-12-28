import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import {
  beginCliProbe,
  cliFingerprint,
  cliInstallationRevision,
  verifiedCapabilities,
} from "../src/bridge/probed.mjs";

const packageContent = '{"version":"1.0.0"}';

function fixture() {
  const root = fixtureDirectory("ab-cli-evidence-");
  const dir = join(root, "cli");
  const entry = join(dir, "index.mjs");
  const pkg = join(dir, "package.json");
  const report = join(root, "assets", "cli-capabilities.json");
  mkdirSync(dir);
  mkdirSync(join(root, "assets"));
  writeFileSync(pkg, packageContent);
  const spec = { command: process.execPath, args: [entry] };
  return { root, entry, pkg, report, spec };
}

function onOpen(t, target, before) {
  const open = fs.openSync;
  mockBuiltin(t, fs, "openSync", (file, ...args) => {
    const replacement = file === target ? before() : undefined;
    return open(replacement ?? file, ...args);
  });
}

test("verification requires a current fingerprint of the entry and enclosing manifest", () => {
  const { root, entry, pkg, report, spec } = fixture();
  const content = "cli entry";
  writeFileSync(entry, content);
  utimesSync(pkg, 1_000_000_000, 1_000_000_000);
  const fingerprint = createHash("sha256")
    .update(content)
    .update(packageContent)
    .digest("hex");
  const evidence = { verified: true, fingerprint, persistent: true };
  writeFileSync(report, JSON.stringify({ agents: { codex: evidence } }));
  assert.equal(cliFingerprint(spec), fingerprint);
  assert.deepEqual(verifiedCapabilities(root, "codex", spec), evidence);

  writeFileSync(pkg, '{"version":"1.0.1"}');
  utimesSync(pkg, 1_000_000_010, 1_000_000_010);
  assert.equal(verifiedCapabilities(root, "codex", spec), null);
  writeFileSync(report, "malformed JSON");
  assert.throws(() => verifiedCapabilities(root, "codex", spec), SyntaxError);
});

test("refreshing an entry fingerprint preserves its original eviction order", (t) => {
  const { entry, spec } = fixture();
  writeFileSync(entry, "old");
  let reads = 0;
  onOpen(t, entry, () => { reads++; });
  const insert = (index) => {
    const other = entry + index;
    writeFileSync(other, "fixture");
    assert.ok(cliFingerprint({ command: other }));
  };
  const first = cliFingerprint(spec);
  for (let i = 1; i < 32; i++) insert(i);
  assert.equal(cliFingerprint(spec), first);
  assert.equal(reads, 1);
  writeFileSync(entry, "changed");
  const updated = cliFingerprint(spec);
  assert.notEqual(updated, first);
  assert.equal(cliFingerprint(spec), updated);
  assert.equal(reads, 2);
  insert(32);
  assert.equal(cliFingerprint(spec), updated);
  assert.equal(reads, 3);
});

test("a missing CLI cannot match evidence with a null fingerprint", () => {
  const { root, report, spec } = fixture();
  writeFileSync(
    report,
    JSON.stringify({
      agents: { codex: { verified: true, fingerprint: null } },
    }),
  );
  assert.equal(cliFingerprint(spec), null);
  assert.equal(verifiedCapabilities(root, "codex", spec), null);
});

test("a CLI removed between discovery and reading is treated as missing", (t) => {
  const { entry, spec } = fixture();
  writeFileSync(entry, "cli entry");
  onOpen(t, entry, () => fs.unlinkSync(entry));
  assert.equal(cliFingerprint(spec), null);
});

test("installation identity tracks the launcher independently of the capability fingerprint", () => {
  const { root, entry, spec } = fixture();
  const command = join(root, "launcher.exe");
  writeFileSync(command, "launcher");
  writeFileSync(entry, "cli entry");
  const launch = { ...spec, command };
  const initial = cliInstallationRevision(launch);
  const fingerprint = cliFingerprint(launch);
  assert.ok(initial);
  writeFileSync(command, "replacement launcher");
  assert.notEqual(cliInstallationRevision(launch), initial);
  assert.equal(cliFingerprint(launch), fingerprint);
});

test("an update during the read is never cached as a stable fingerprint", (t) => {
  const { entry, spec } = fixture();
  writeFileSync(entry, "cli entry");
  const updated = "updated cli entry";
  const open = fs.openSync;
  let replaced = false;
  onOpen(t, entry, () => {
    if (replaced) return;
    replaced = true;
    const fd = open(entry, "w");
    try {
      writeFileSync(fd, updated);
    } finally {
      fs.closeSync(fd);
    }
  });
  assert.equal(cliFingerprint(spec), null);
  assert.equal(
    cliFingerprint(spec),
    createHash("sha256").update(updated).update(packageContent).digest("hex"),
  );
});

test("an open descriptor for a different file cannot populate the cache", (t) => {
  const { root, entry, spec } = fixture();
  const content = "cli entry";
  const alternate = join(root, "alternate.mjs");
  writeFileSync(entry, content);
  writeFileSync(alternate, "different cli entry");
  let redirected = false;
  onOpen(t, entry, () => {
    if (redirected) return;
    redirected = true;
    return alternate;
  });
  assert.equal(cliFingerprint(spec), null);
  assert.equal(
    cliFingerprint(spec),
    createHash("sha256").update(content).update(packageContent).digest("hex"),
  );
});

test("CLI access errors retain their original diagnostics", (t) => {
  const { entry, spec } = fixture();
  writeFileSync(entry, "cli entry");
  const denied = Object.assign(new Error("mock access denied"), {
    code: "EACCES",
  });
  onOpen(t, entry, () => {
    throw denied;
  });
  assert.throws(
    () => cliFingerprint(spec),
    (error) => error === denied,
  );
});

test("a close failure cannot hide a CLI read error or turn it into absence", (t) => {
  const { entry, spec } = fixture();
  writeFileSync(entry, "entry");
  const failure = Object.assign(new Error("read failed"), { code: "EIO" });
  const close = fs.closeSync;
  mockBuiltin(t, fs, "readSync", () => { throw failure; }, { times: 1 });
  mockBuiltin(t, fs, "closeSync", fd => {
    close(fd);
    throw Object.assign(new Error("close failed"), { code: "ENOENT" });
  }, { times: 1 });
  assert.throws(() => cliFingerprint(spec), error => error === failure);
  restoreBuiltins(t);
  assert.ok(cliFingerprint(spec));
});

test("a short CLI read followed by early EOF cannot populate the fingerprint cache", (t) => {
  const { entry, spec } = fixture();
  writeFileSync(entry, "entry");
  const read = fs.readSync;
  let calls = 0;
  mockBuiltin(t, fs, "readSync", (fd, buffer, offset, length, position) => {
    calls++;
    if (calls === 2) return 0;
    return read(fd, buffer, offset, Math.min(length, 2), position);
  });
  assert.equal(cliFingerprint(spec), null);
  assert.equal(cliFingerprint(spec), createHash("sha256").update("entry").update(packageContent).digest("hex"));
});

test("a fingerprint rejects growth without following the appended bytes", (t) => {
  const { entry, spec } = fixture();
  writeFileSync(entry, "entry");
  const read = fs.readSync;
  let bytes = 0;
  mockBuiltin(t, fs, "readSync", (...args) => {
    if (!bytes) fs.appendFileSync(entry, "extension");
    const count = read(...args);
    bytes += count;
    return count;
  });
  assert.equal(cliFingerprint(spec), null);
  assert.equal(bytes, 5);
});

test("binding a probe keeps the original fingerprint only across a stable CLI", () => {
  const { entry, spec } = fixture();
  assert.throws(() => beginCliProbe("codex", spec), /CLI_NOT_INSTALLED: codex/);
  spec.available = "false";
  assert.throws(() => beginCliProbe("codex", spec), /CLI_NOT_INSTALLED: codex/);
  spec.available = true;
  assert.throws(
    () => beginCliProbe("codex", spec),
    /CLI_PROBE_FINGERPRINT_UNAVAILABLE: codex/,
  );

  writeFileSync(entry, "cli entry before probe");
  const confirm = beginCliProbe("codex", spec);
  assert.equal(confirm(), cliFingerprint(spec));
  writeFileSync(entry, "another cli installed during the probe");
  assert.throws(confirm, /CLI_CHANGED_DURING_PROBE: codex/);
});

test("only literal verified evidence with the active fingerprint can authorize a CLI", () => {
  const { root, entry, spec, report } = fixture();
  writeFileSync(entry, "trusted fixture");
  const fingerprint = cliFingerprint(spec);
  for (const verified of [false, "false", 1, "true", [], {}, null, undefined, true]) {
    const item = { verified, fingerprint };
    writeFileSync(report, JSON.stringify({ agents: { codex: item } }));
    assert.deepEqual(verifiedCapabilities(root, "codex", spec), verified === true ? item : null);
  }
});
