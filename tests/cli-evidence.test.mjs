import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  beginCliProbe,
  cliFingerprint,
  cliInstallationRevision,
  verifiedCapabilities,
} from "../src/bridge/probed.mjs";

const packageContent = '{"version":"1.0.0"}';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ab-cli-evidence-"));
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
  t.mock.method(fs, "openSync", (file, ...args) => {
    const replacement = file === target ? before() : undefined;
    return open(replacement ?? file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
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

test("binding a probe keeps the original fingerprint only across a stable CLI", () => {
  const { entry, spec } = fixture();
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
