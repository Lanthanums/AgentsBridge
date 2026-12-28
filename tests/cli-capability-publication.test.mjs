import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, {
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { cliCapabilitiesPendingName } from "../scripts/asset-publication.mjs";
import { publishCliCapabilities as publish } from "../scripts/publish-cli-capabilities.mjs";
import {
  cliCapabilitiesPath,
  readCliCapabilities,
} from "../src/bridge/probed.mjs";

const publisher = new URL(
  "../scripts/publish-cli-capabilities.mjs",
  import.meta.url,
);
const older = {
  verified: true,
  fingerprint: "older",
  probed_at: "2026-01-01T00:00:00.000Z",
};
const newer = {
  verified: true,
  fingerprint: "newer",
  probed_at: "2026-01-02T00:00:00.000Z",
};

// These publication fixtures model independent installations with synthetic
// fingerprints. The report tests exercise discovery on actual files.
function publishCliCapabilities(root, proposals, currentFingerprint = kind => proposals[kind].fingerprint) {
  publish(root, proposals, { checkEvidence() {}, currentFingerprint });
}

function writerScript(root, proposals, before) {
  return `
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    const root = ${JSON.stringify(root)};
    const proposals = ${JSON.stringify(proposals)};
    ${before}
    syncBuiltinESMExports();
    const {publishCliCapabilities} = await import(${JSON.stringify(publisher.href)});
    publishCliCapabilities(root, proposals, { checkEvidence() {}, currentFingerprint: kind => proposals[kind].fingerprint });
  `;
}

function start(script) {
  const child = spawn(
    process.execPath,
    ["--input-type=module", "--eval", script],
    {
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 15000,
    },
  );
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  return once(child, "close").then(([code]) => assert.equal(code, 0, errors));
}

async function waitFor(path) {
  const deadline = Date.now() + 5000;
  while (!existsSync(path)) {
    assert.ok(Date.now() < deadline, `No fixture signal at ${path}`);
    await wait(20);
  }
}

test("overlapping publishers merge the latest manifest instead of overwriting it", async () => {
  const root = fixtureDirectory("ab-capability-publish-");
  publishCliCapabilities(root, { codex: older });
  const manifest = cliCapabilitiesPath(root);
  const ready = join(root, "read");
  const release = join(root, "release");
  const contenderReady = join(root, "contender");
  const initial = JSON.parse(readFileSync(manifest, "utf8"));
  initial.extension = "preserve";
  writeFileSync(manifest, JSON.stringify(initial));

  const first = start(
    writerScript(
      root,
      { codex: newer },
      `
    const originalRead = fs.readFileSync;
    const waitWord = new Int32Array(new SharedArrayBuffer(4));
    fs.readFileSync = (file, ...args) => {
      const value = originalRead(file, ...args);
      if (file === ${JSON.stringify(manifest)}) {
        fs.writeFileSync(${JSON.stringify(ready)}, "");
        const deadline = Date.now() + 8000;
        while (!fs.existsSync(${JSON.stringify(release)})) {
          if (Date.now() > deadline) throw new Error("Fixture release timed out");
          Atomics.wait(waitWord, 0, 0, 20);
        }
      }
      return value;
    };
  `,
    ),
  );
  let second;
  try {
    await waitFor(ready);
    second = start(
      writerScript(
        root,
        { kimi: newer, codex: older },
        `const { DatabaseSync } = await import("node:sqlite");
          const { default: assert } = await import("node:assert/strict");
          const exec = DatabaseSync.prototype.exec;
          DatabaseSync.prototype.exec = function (sql) {
            if (sql.includes("BEGIN IMMEDIATE")) {
              assert.throws(
                () => exec.call(this, "PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;"),
                /database is locked/,
              );
              fs.writeFileSync(${JSON.stringify(contenderReady)}, "");
            }
            return exec.call(this, sql);
          };`,
      ),
    );
    await waitFor(contenderReady);
    assert.deepEqual(readCliCapabilities(root), initial);
  } finally {
    writeFileSync(release, "");
    await Promise.all([first, second]);
  }
  assert.deepEqual(readCliCapabilities(root), {
    schema_version: 1,
    extension: "preserve",
    agents: { codex: newer, kimi: newer },
  });
});

test("a publisher that exits before replacing the manifest leaves a readable snapshot and releases the lock", () => {
  const root = fixtureDirectory("ab-capability-crash-");
  publishCliCapabilities(root, { codex: older });
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      writerScript(
        root,
        { codex: newer },
        "fs.renameSync = () => process.exit(37);",
      ),
    ],
    { timeout: 15000, encoding: "utf8" },
  );
  assert.equal(result.status, 37, result.stderr);
  assert.deepEqual(readCliCapabilities(root).agents, { codex: older });

  publishCliCapabilities(root, { codex: newer });
  assert.deepEqual(readCliCapabilities(root).agents, { codex: newer });
  assert.equal(
    existsSync(join(root, "assets", cliCapabilitiesPendingName)),
    false,
  );
});

test("a failed replacement releases the writer lock and preserves the manifest", (t) => {
  const root = fixtureDirectory("ab-capability-rename-failure-");
  publishCliCapabilities(root, { codex: older });
  const rename = fs.renameSync;
  const failure = Object.assign(new Error("Fixture replacement failed"), {
    code: "EPERM",
  });
  let attempts = 0;
  mockBuiltin(t, fs, "renameSync", (...args) => {
    if (++attempts === 1) throw failure;
    return rename(...args);
  });
  assert.throws(
    () => publishCliCapabilities(root, { codex: newer }),
    (error) => error === failure,
  );
  assert.deepEqual(readCliCapabilities(root).agents, { codex: older });
  assert.equal(
    existsSync(join(root, "assets", cliCapabilitiesPendingName)),
    false,
  );
  publishCliCapabilities(root, { codex: newer });
  assert.deepEqual(readCliCapabilities(root).agents, { codex: newer });
});

test("invalid verification claims cannot replace evidence or outrank a real probe", () => {
  const root = fixtureDirectory("ab-capability-claims-");
  publishCliCapabilities(root, { codex: older });
  const manifest = cliCapabilitiesPath(root);
  const initial = readFileSync(manifest, "utf8");
  for (const invalid of [
    { verified: "false" }, { verified: 1 }, { verified: null },
    { fingerprint: null }, { fingerprint: " " }, { fingerprint: 4 },
    { probed_at: undefined }, { probed_at: "unknown" }, { probed_at: 0 },
  ]) {
    assert.throws(() => publishCliCapabilities(root, {
      kimi: newer, codex: { ...newer, ...invalid },
    }), /INVALID_CLI_CAPABILITY_PROPOSAL/);
    assert.equal(readFileSync(manifest, "utf8"), initial);
  }
  for (const invalid of [{ verified: "false" }, { fingerprint: null }]) {
    const stored = { ...newer, ...invalid, extension: "preserved" };
    writeFileSync(manifest, JSON.stringify({ agents: { codex: stored } }));
    publishCliCapabilities(root, { codex: older });
    assert.deepEqual(readCliCapabilities(root).agents.codex, { ...older, extension: "preserved" });
  }
});

test("probe paths belong to a fingerprint, while other metadata survives CLI replacements", () => {
  const root = fixtureDirectory("ab-capability-source-");
  const original = { ...older, adapter_probe: "old.json", extension: { enabled: true } };
  publishCliCapabilities(root, { codex: original });
  const execution = { ...older, execution_probe: "same.json" };
  publishCliCapabilities(root, { codex: execution });
  assert.deepEqual(readCliCapabilities(root).agents.codex, { ...original, ...execution });

  const replacement = { ...newer, adapter_probe: "new.json" };
  publishCliCapabilities(root, { codex: replacement });
  assert.deepEqual(readCliCapabilities(root).agents.codex, { ...replacement, extension: original.extension });
  publishCliCapabilities(root, { codex: execution });
  assert.deepEqual(readCliCapabilities(root).agents.codex, { ...replacement, extension: original.extension });
});

test("a malformed manifest is never replaced and an unreadable shape grants no evidence", () => {
  const root = fixtureDirectory("ab-capability-shape-");
  publishCliCapabilities(root, { codex: older });
  const path = cliCapabilitiesPath(root);
  for (const entry of [null, [], false, "value", { agents: null }, { agents: [] }, { agents: "codex" }]) {
    const bytes = JSON.stringify(entry);
    writeFileSync(path, bytes);
    assert.throws(() => publishCliCapabilities(root, { codex: newer }), /INVALID_CLI_CAPABILITY_MANIFEST/);
    assert.equal(readFileSync(path, "utf8"), bytes);
    assert.equal(readCliCapabilities(root), null);
  }
});

test("publication checks the same own values it persists", () => {
  const root = fixtureDirectory("ab-capability-proposal-");
  publishCliCapabilities(root, { codex: older });
  const path = cliCapabilitiesPath(root);
  const bytes = readFileSync(path, "utf8");
  const inherited = Object.assign(Object.create({ verified: true }), {
    fingerprint: "changed", probed_at: newer.probed_at,
  });
  for (const proposal of [
    { codex: inherited }, { reviewer: newer }, { ["__proto__"]: newer },
    { codex: { ...newer, toJSON: () => older } },
  ]) {
    assert.throws(() => publishCliCapabilities(root, proposal), /INVALID_CLI_CAPABILITY_PROPOSAL/);
    assert.equal(readFileSync(path, "utf8"), bytes);
  }
  let reads = 0;
  publishCliCapabilities(root, { codex: { ...newer, get fingerprint() { return ++reads === 1 ? "first" : "second"; } } }, () => "first");
  assert.equal(readCliCapabilities(root).agents.codex.fingerprint, "first");
  assert.equal(reads, 1);
});

test("a structurally unreadable agent entry cannot be replaced as if it was absent", () => {
  const root = fixtureDirectory("ab-capability-entry-");
  publishCliCapabilities(root, { codex: older });
  const path = cliCapabilitiesPath(root);
  for (const malformed of [false, [], null, "broken"]) {
    const bytes = JSON.stringify({ agents: { codex: malformed, newer_worker: "opaque" } });
    writeFileSync(path, bytes);
    assert.throws(() => publishCliCapabilities(root, { codex: newer }), /INVALID_CLI_CAPABILITY_MANIFEST/);
    assert.equal(readFileSync(path, "utf8"), bytes);
    publishCliCapabilities(root, { dsh: newer });
    assert.deepEqual(readCliCapabilities(root).agents, { codex: malformed, newer_worker: "opaque", dsh: newer });
  }
});

test("a redirected assets folder cannot receive capabilities or lose a pending file", () => {
  const root = fixtureDirectory("ab-capability-alias-");
  const other = fixtureDirectory("ab-other-assets-");
  const pending = join(other, cliCapabilitiesPendingName);
  writeFileSync(pending, "unrelated");
  fs.symlinkSync(other, join(root, "assets"), "junction");
  assert.throws(() => publishCliCapabilities(root, { codex: older }), /regular asset directory/);
  assert.deepEqual(fs.readdirSync(other), [cliCapabilitiesPendingName]);
  assert.equal(readFileSync(pending, "utf8"), "unrelated");
});

for (const stale of [false, true]) {
  test("a replaced asset directory keeps its own manifest and pending file on " + (stale ? "failure" : "commit"), () => {
    const root = fixtureDirectory("ab-capability-owner-");
    const assets = join(root, "assets");
    publishCliCapabilities(root, { codex: older });
    const original = readFileSync(cliCapabilitiesPath(root));
    const pending = join(assets, cliCapabilitiesPendingName);
    assert.throws(() => publishCliCapabilities(root, { codex: newer }, () => {
      fs.renameSync(assets, join(root, "previous"));
      fs.mkdirSync(assets);
      writeFileSync(cliCapabilitiesPath(root), original);
      writeFileSync(pending, "unrelated");
      return stale ? null : newer.fingerprint;
    }), stale ? /CLI_CHANGED_DURING_PROBE/ : /Asset directory changed/);
    assert.deepEqual(readFileSync(cliCapabilitiesPath(root)), original);
    assert.equal(readFileSync(pending, "utf8"), "unrelated");
  });
}

test("an empty publication leaves assets absent and cannot adopt a concurrent first writer", () => {
  const root = fixtureDirectory("ab-first-assets-");
  const assets = join(root, "assets");
  publishCliCapabilities(root, {});
  assert.equal(existsSync(assets), false);
  const proposal = {
    ...newer,
    get metadata() {
      fs.mkdirSync(assets);
      writeFileSync(join(assets, "unrelated"), "keep");
      return "example";
    },
  };
  assert.throws(() => publishCliCapabilities(root, { codex: proposal }, () => newer.fingerprint), { code: "EEXIST" });
  assert.deepEqual(fs.readdirSync(assets), ["unrelated"]);
});
