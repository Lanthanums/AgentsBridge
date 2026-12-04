import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, {
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import {
  cliCapabilitiesPendingName,
  publishCliCapabilities,
} from "../scripts/publish-cli-capabilities.mjs";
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

function writerScript(root, proposals, before) {
  return `
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    const root = ${JSON.stringify(root)};
    const proposals = ${JSON.stringify(proposals)};
    ${before}
    syncBuiltinESMExports();
    const {publishCliCapabilities} = await import(${JSON.stringify(publisher.href)});
    publishCliCapabilities(root, proposals);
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
  const root = mkdtempSync(join(tmpdir(), "ab-capability-publish-"));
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
  const root = mkdtempSync(join(tmpdir(), "ab-capability-crash-"));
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
  const root = mkdtempSync(join(tmpdir(), "ab-capability-rename-failure-"));
  publishCliCapabilities(root, { codex: older });
  const rename = fs.renameSync;
  const failure = Object.assign(new Error("Fixture replacement failed"), {
    code: "EPERM",
  });
  let attempts = 0;
  t.mock.method(fs, "renameSync", (...args) => {
    if (++attempts === 1) throw failure;
    return rename(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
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
