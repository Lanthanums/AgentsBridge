import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { verifiedCapabilities } from "../src/bridge/probed.mjs";

test("the report generator publishes only probe evidence for the current CLI", () => {
  const root = mkdtempSync(join(tmpdir(), "ab-report-provenance-"));
  for (const relative of [
    "scripts/capability-report.mjs",
    "scripts/cli-probe-paths.mjs",
    "scripts/publish-cli-capabilities.mjs",
    "src/bridge/discover.mjs",
    "src/bridge/paths.mjs",
    "src/bridge/file-publication.mjs",
    "src/bridge/probed.mjs",
  ]) {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(new URL(`../${relative}`, import.meta.url), path);
  }
  const outputs = join(root, "outputs", "cli-probes");
  mkdirSync(outputs, { recursive: true });
  const raw = join(outputs, "codex-adapter.json");
  const manifest = join(root, "assets", "cli-capabilities.json");
  const workspace = join(root, "private/probe-workspace");
  mkdirSync(workspace, { recursive: true });
  const entry = join(workspace, "test-cli.exe");
  const absent = join(root, "absent");
  const pkg = '{"type":"module"}';
  writeFileSync(join(root, "package.json"), pkg);
  const env = {
    ...process.env,
    AGENTSBRIDGE_HOME: root,
    LOCALAPPDATA: root,
    APPDATA: root,
    MESH_CODEX_EXE: "./test-cli.exe",
    MESH_DSH_BIN: absent,
    MESH_KIMI_MAIN: absent,
    MESH_CURSOR_EXE: absent,
  };
  const fingerprint = (text) =>
    createHash("sha256").update(text).update(pkg).digest("hex");
  const newCLI = "new CLI; never execute this file";
  writeFileSync(entry, newCLI);

  function generate() {
    const processResult = spawnSync(
      process.execPath,
      [join(root, "scripts", "capability-report.mjs")],
      { cwd: root, env, encoding: "utf8" },
    );
    assert.equal(processResult.status, 0, processResult.stderr);
    return JSON.parse(readFileSync(manifest, "utf8")).agents.codex;
  }

  const successfulProbe = {
    session_id: "fixture-session",
    resume_match: true,
    context_preserved: true,
    probed_at: "2026-01-01T00:00:00.000Z",
  };
  writeFileSync(raw, JSON.stringify(successfulProbe));
  assert.equal(generate().verified, false);
  writeFileSync(
    raw,
    JSON.stringify({ ...successfulProbe, fingerprint: fingerprint("old CLI") }),
  );
  assert.equal(generate().verified, false);

  const freshEvidence = {
    ...successfulProbe,
    fingerprint: fingerprint(newCLI),
  };
  for (const probed_at of [undefined, "not a date"]) {
    writeFileSync(raw, JSON.stringify({ ...freshEvidence, probed_at }));
    assert.equal(generate().verified, false);
  }
  writeFileSync(raw, JSON.stringify(freshEvidence));
  const verified = generate();
  assert.equal(verified.verified, true);
  assert.equal(verified.probed_at, freshEvidence.probed_at);
  assert.equal(verified.fingerprint, freshEvidence.fingerprint);

  const report = JSON.parse(readFileSync(manifest, "utf8"));
  assert.equal(report.schema_version, 1);
  report.retained_metadata = "fixture";
  report.agents.antigravity = { verified: false, unresolved: true };
  const modelEvidence = {
    ...verified,
    execution_probe: "outputs/model-options/execution-live.json",
    retained_metadata: "fixture",
    probed_at: "2026-01-02T00:00:00.000Z",
  };
  report.agents.codex = modelEvidence;
  writeFileSync(manifest, JSON.stringify(report));
  for (const evidence of [
    successfulProbe,
    { ...freshEvidence, probed_at: undefined },
    { ...freshEvidence, probed_at: "not a date" },
    freshEvidence,
  ]) {
    writeFileSync(raw, JSON.stringify(evidence));
    assert.deepEqual(generate(), modelEvidence);
    assert.deepEqual(JSON.parse(readFileSync(manifest, "utf8")), report);
  }
  writeFileSync(entry, "replacement CLI");
  assert.deepEqual(generate(), modelEvidence);
  assert.equal(verifiedCapabilities(root, "codex", { command: entry }), null);
});
