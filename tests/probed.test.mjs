import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { join } from "node:path";
import { cliFingerprint, verifiedCapabilities } from "../src/bridge/probed.mjs";

test("CLI verification requires a local proof for the exact executable", () => {
  const home = fixtureDirectory("ab-probed-");
  const spec = { command: join(home, "test-cli.exe"), args: [] };
  const directory = join(home, "cli-verifications");
  const file = join(directory, "codex.json");
  writeFileSync(spec.command, "demo CLI");
  assert.equal(verifiedCapabilities(home, "codex", spec), null);
  mkdirSync(directory);
  writeFileSync(file, "{bad json");
  assert.equal(verifiedCapabilities(home, "codex", spec), null);
  writeFileSync(file, JSON.stringify({ verified: true, fingerprint: null }));
  assert.equal(verifiedCapabilities(home, "codex", { command: "" }), null);
  const proof = { verified: true, fingerprint: cliFingerprint(spec) };
  writeFileSync(file, JSON.stringify(proof));
  assert.deepEqual(verifiedCapabilities(home, "codex", spec), proof);
  assert.equal(verifiedCapabilities(home, "dsh", spec), null);
  assert.equal(verifiedCapabilities(home, "../cli-verifications/codex", spec), null);
  mkdirSync(join(home, "assets"));
  const fileForAll = join(home, "assets/cli-capabilities.json");
  for (const revoked of [false, null, { verified: false }, { ...proof, fingerprint: "different" }]) {
    writeFileSync(fileForAll, JSON.stringify({ agents: { codex: revoked } }));
    assert.equal(verifiedCapabilities(home, "codex", spec), null);
  }
  writeFileSync(fileForAll, JSON.stringify({ agents: { kimi: proof } }));
  assert.deepEqual(verifiedCapabilities(home, "codex", spec), proof);
  writeFileSync(spec.command, "new CLI build");
  assert.equal(verifiedCapabilities(home, "codex", spec), null);
});
