import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createProbeRoot } from "./fixtures/cli-probe.mjs";
import { createAdapter } from "../src/bridge/adapters/index.mjs";
import { workerKinds, usesGoogleAcp } from "../src/bridge/agents.mjs";
import { isDeepStrictEqual } from "node:util";
import { verifiedCapabilities } from "../src/bridge/probed.mjs";

function reportFixture() {
  const root = createProbeRoot();
  mkdirSync(join(root, "docs"));
  copyFileSync(new URL("../docs/cli-capabilities.md", import.meta.url), join(root, "docs/cli-capabilities.md"));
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

  function run({ script = "capability-report", preload, extraEnv, flags = [] } = {}) {
    const args = preload ? ["--require", preload] : [];
    const result = spawnSync(process.execPath, [...args, "scripts/" + script + ".mjs", ...flags], {
      cwd: root, env: { ...env, ...extraEnv }, encoding: "utf8", windowsHide: true, timeout: 10000,
    });
    assert.ifError(result.error);
    return result;
  }

  function generate() {
    const processResult = run();
    assert.equal(processResult.status, 0, processResult.stderr);
    return JSON.parse(readFileSync(manifest, "utf8")).agents.codex;
  }

  return { root, outputs, manifest, workspace, env, entry, newCLI, raw, fingerprint, run, generate };
}

test("a capability report cannot silently ignore a request for a partial run", () => {
  const { root, outputs, manifest, run } = reportFixture();
  const catalog = join(outputs, "event-catalog.json");
  const notes = join(root, "docs/cli-capabilities.md");
  const previous = readFileSync(notes);
  writeFileSync(catalog, "previous run");
  const result = run({ flags: ["--agents=codex"] });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Unknown option/);
  assert.equal(readFileSync(catalog, "utf8"), "previous run");
  assert.equal(existsSync(manifest), false);
  assert.deepEqual(readFileSync(notes), previous);
});

test("the report generator publishes only probe evidence for the current CLI", () => {
  const { root, outputs, manifest, run, entry, newCLI, raw, fingerprint, generate } = reportFixture();
  const notes = join(root, "docs/cli-capabilities.md");
  const original = ("Manual title\n" + readFileSync(notes, "utf8") + "\nManual footnote\n").replace(/\r?\n/g, "\r\n");
  writeFileSync(notes, original);
  writeFileSync(join(outputs, "codex-sample.jsonl"), JSON.stringify({ method: "fixture<&>\nsecond" }) + "\n");
  generate();
  const agents = JSON.parse(readFileSync(manifest, "utf8")).agents;
  assert.deepEqual(Object.keys(agents), ["codex", "dsh", "kimi", "cursor"]);
  for (const [kind, evidence] of Object.entries(agents)) {
    const { probed, usage = "native_tokens", ...capabilities } = runtimeAdapter(kind).capabilities;
    const { verified, fingerprint, probed_at, ...recorded } = evidence;
    assert.equal(probed, true);
    assert.deepEqual(recorded, { ...capabilities, usage });
  }
  const generated = readFileSync(notes, "utf8");
  const outside = (text) => text.replace(/<!-- observed-cli-events -->[\s\S]*?<!-- \/observed-cli-events -->/, "");
  assert.equal(outside(generated), outside(original));
  assert.ok(generated.includes("<code>fixture&lt;&amp;&gt; second</code>"));
  assert.equal(generated.replaceAll("\r\n", "").includes("\n"), false);
  generate();
  assert.equal(readFileSync(notes, "utf8"), generated);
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
  for (const conflict of [
    { kind: "dsh" }, { session_id: " " }, { resumed_id: "another" },
    { fresh: { session_id: "another" } }, { resumed: { session_id: "another" } },
    { resume_match: "false" }, { context_preserved: "false" },
    { cleanup_error: "interrupted" }, { error: "" }, { verified: false },
    { verified: true }, { tool_verified: false }, { tool_verified: true },
  ]) {
    writeFileSync(raw, JSON.stringify({ ...freshEvidence, ...conflict }));
    assert.equal(generate().verified, false, JSON.stringify(conflict));
  }
  writeFileSync(raw, JSON.stringify(freshEvidence));
  const verified = generate();
  assert.equal(verified.verified, true);
  assert.equal(verified.probed_at, freshEvidence.probed_at);
  assert.equal(verified.fingerprint, freshEvidence.fingerprint);

  const complete = {
    ...freshEvidence, kind: "codex", verified: true, tool_verified: true,
    resumed_id: freshEvidence.session_id,
    fresh: { session_id: freshEvidence.session_id }, resumed: { session_id: freshEvidence.session_id },
    probed_at: "2026-01-01T12:00:00.000Z",
  };
  writeFileSync(raw, JSON.stringify(complete));
  assert.equal(generate().probed_at, complete.probed_at);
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
  // Inject a manual edit just after the report reads the source document.
  writeFileSync(notes, original);
  const race = join(root, "manual-edit.cjs");
  writeFileSync(race, [
    "const fs = require('node:fs'), read = fs.readFileSync;",
    "fs.readFileSync = function(path, ...args) {",
    "  const result = read.call(fs, path, ...args);",
    "  if (path === process.env.NOTES) fs.appendFileSync(path, 'manual edit');",
    "  return result;",
    "};",
    "require('node:module').syncBuiltinESMExports();",
  ].join("\n"));
  const raced = run({ preload: race, extraEnv: { NOTES: notes } });
  assert.equal(raced.status, 1);
  assert.match(raced.stderr, /CLI_EVENT_SECTION_CHANGED/);
  assert.ok(readFileSync(notes, "utf8").startsWith(original + "manual edit"));
  for (const invalid of [original.replace("<!-- observed-cli-events -->", ""), original + "<!-- /observed-cli-events -->"]) {
    writeFileSync(notes, invalid);
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /INVALID_CLI_EVENT_SECTION/);
    assert.equal(readFileSync(notes, "utf8"), invalid);
    assert.deepEqual(JSON.parse(readFileSync(manifest, "utf8")), report);
  }
});

function runtimeAdapter(kind, probe = true) {
  const spec = { available: true, command: "fixture", args: [] };
  return createAdapter(kind, { specs: { [kind]: spec }, probe });
}

test("the public CLI manifest contains protocol metadata only", () => {
  const manifest = JSON.parse(readFileSync(new URL("../assets/cli-capabilities.json", import.meta.url), "utf8"));
  const agents = {};
  for (const kind of workerKinds.filter(kind => !usesGoogleAcp(kind))) {
    const { probed, usage = "native_tokens", ...features } = runtimeAdapter(kind).capabilities;
    agents[kind] = { ...features, usage };
  }
  // Never echo a local proof in the failure report.
  assert.ok(isDeepStrictEqual(manifest, { schema_version: 1, agents }),
    "Restore the protocol-only CLI manifest before publishing.");
  const guide = readFileSync(new URL("../docs/cli-capabilities.md", import.meta.url), "utf8");
  assert.ok(/<!-- observed-cli-events -->\s*<!-- \/observed-cli-events -->/.test(guide),
    "Remove local observations from the public CLI guide.");
});

test("worker defaults stay private to each adapter and preserve the probe gates", () => {
  const rpc = { persistent: true, interrupt: "protocol_and_tree", token_delta: true };
  const expected = {
    codex: { ...rpc, probed: true },
    dsh: { ...rpc, token_delta: false, usage: "context_only", probed: true },
    kimi: { ...rpc, usage: "context_only", probed: true },
    cursor: { persistent: false, interrupt: "tree", token_delta: true, probed: true },
    antigravity: rpc,
  };
  assert.deepEqual(Object.keys(expected), workerKinds);
  for (const kind of workerKinds) {
    const adapter = runtimeAdapter(kind);
    assert.equal(adapter.kind, kind);
    assert.deepEqual(adapter.capabilities, expected[kind]);
    adapter.capabilities.probed = false;
    adapter.capabilities.token_delta = !adapter.capabilities.token_delta;
    assert.deepEqual(runtimeAdapter(kind).capabilities, expected[kind]);
    if (kind === "antigravity")
      assert.deepEqual(runtimeAdapter(kind, false).capabilities, rpc);
    else assert.throws(() => runtimeAdapter(kind, false), /CLI_CAPABILITIES_CHANGED/);
  }
  for (const kind of ["gemini", "claude"])
    assert.throws(() => runtimeAdapter(kind), /CLI_NOT_PROBED/);
});

test("only an explicit boolean probe can start an unverified static adapter", () => {
  for (const kind of workerKinds.filter((kind) => kind !== "antigravity")) {
    for (const probe of ["false", "true", 1, [], {}, null, false])
      assert.throws(() => runtimeAdapter(kind, probe), /CLI_CAPABILITIES_CHANGED/);
    const options = Object.assign(Object.create({ probe: true }), {
      specs: { [kind]: { command: "fixture", available: true } },
    });
    assert.throws(() => createAdapter(kind, options), /CLI_CAPABILITIES_CHANGED/);
  }
});

test("adapters pin the available executable and its arguments before probe or negotiation", () => {
  for (const kind of workerKinds) {
    const spec = { available: true, command: "fixture", args: ["original"] };
    const adapter = createAdapter(kind, { specs: { [kind]: spec }, probe: true });
    spec.command = "another";
    spec.args[0] = "another";
    assert.equal(adapter.launchSpec.command, "fixture");
    assert.deepEqual(adapter.launchSpec.args, ["original"]);
    assert.ok(Object.isFrozen(adapter.launchSpec));
    assert.ok(Object.isFrozen(adapter.launchSpec.args));
  }
});

test("probe and negotiated workers require a usable launch command", () => {
  for (const kind of workerKinds) {
    for (const invalid of [{ available: "false" }, { command: null }, { command: "" }, { args: "entry" }, { args: [false] }]) {
      const spec = { available: true, command: "fixture", ...invalid };
      assert.throws(() => createAdapter(kind, { specs: { [kind]: spec }, probe: true }), /CLI_NOT_INSTALLED/);
    }
  }
});

test("ACP declarations follow discovered entries even with a second npm installation", () => {
  const { root, outputs, workspace, env, generate } = reportFixture();
  const sdk = "node_modules/@agentclientprotocol/sdk/dist/schema/types.gen.d.ts";
  function write(path, text) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  function declared() {
    generate();
    return JSON.parse(readFileSync(join(outputs, "event-catalog.json"), "utf8")).declared;
  }
  const defaultDsh = join(root, "npm/node_modules/@deepseek-ai/dsh");
  const defaultKimi = join(root, "npm/node_modules/@moonshot-ai/kimi-code/dist/main.mjs");
  write(join(defaultDsh, "lib/bin.js"), "default");
  write(join(defaultDsh, "package.json"), '{"name":"@deepseek-ai/dsh"}');
  write(join(defaultDsh, sdk), 'sessionUpdate: "default_dsh"');
  write(defaultKimi, 'sessionUpdate: "default_kimi"');
  const missing = declared();
  assert.equal(missing.dsh_acp, undefined);
  assert.equal(missing.kimi_acp, undefined);
  delete env.MESH_DSH_BIN;
  delete env.MESH_KIMI_MAIN;
  const defaults = declared();
  assert.deepEqual(defaults.dsh_acp.types, ["default_dsh"]);
  assert.deepEqual(defaults.kimi_acp.types, ["default_kimi"]);

  const dsh = join(workspace, "dsh local");
  const kimi = join(workspace, "kimi.mjs");
  write(join(dsh, "dist/cli.js"), "custom");
  write(join(dsh, "package.json"), '{"name":"@deepseek-ai/dsh"}');
  write(join(dsh, sdk), 'sessionUpdate:"b" | sessionUpdate: "a" | sessionUpdate:"b"');
  write(kimi, 'sessionUpdate: "from_override"');
  env.MESH_DSH_BIN = "./dsh local/dist/cli.js";
  env.MESH_KIMI_MAIN = "./kimi.mjs";
  delete env.APPDATA;
  const local = declared();
  assert.equal(local.dsh_acp.source, join(dsh, sdk));
  assert.deepEqual(local.dsh_acp.types, ["a", "b"]);
  assert.equal(local.kimi_acp.source, kimi);
  assert.deepEqual(local.kimi_acp.types, ["from_override"]);
  for (const manifest of ['{"name":"other"}', "not json"]) {
    write(join(dsh, "package.json"), manifest);
    assert.equal(declared().dsh_acp, undefined);
  }
});

test("only textual event labels enter observations, examples and schema declarations", () => {
  const { root, outputs, generate } = reportFixture();
  const update = (sessionUpdate) => ({ method: "session/update", params: { update: { sessionUpdate } } });
  const native = (data) => ({ type: "native", data });
  const sample = update("tool_call");
  const raw = [
    null, [], {}, { type: "result" }, native(null), native({ type: { secret: "ignored" } }),
    native({ method: ["ignored"] }), native({ role: "  " }), native({ type: 4 }),
    native({ method: "session/update" }), native(update({ secret: "ignored" })),
    native(update([])), native(update("")), native(update("  ")), native(update(undefined)),
    native(sample), native(sample), native({ role: "assistant" }),
    native({ method: "unknown.extension" }), native({ type: "result" }),
  ].map(JSON.stringify).join("\n") + "\n{bad json\n";
  const log = join(outputs, "codex-adapter.jsonl");
  writeFileSync(log, raw);
  const schema = join(root, "private/codex-schema/ServerNotification.json");
  mkdirSync(dirname(schema), { recursive: true });
  const methods = [
    { const: "item/start" }, { const: [] }, { const: { secret: "ignored" } }, { const: "  " },
    { enum: "not an array" }, { enum: [null, 9, "", "item/start", "item/end"] },
  ].map((method) => ({ properties: { method } }));
  writeFileSync(schema, JSON.stringify({ anyOf: methods }));
  generate();
  const report = JSON.parse(readFileSync(join(outputs, "event-catalog.json"), "utf8"));
  assert.deepEqual(report.observed.codex, ["assistant", "result", "session/update:tool_call", "unknown.extension"]);
  assert.deepEqual(report.examples.codex, sample);
  assert.deepEqual(report.declared.codex_app_server.methods, ["item/end", "item/start"]);
  assert.equal(readFileSync(log, "utf8"), raw);
  assert.doesNotMatch(readFileSync(join(root, "docs/cli-capabilities.md"), "utf8"), /\[object Object\]|session\/update:undefined|ignored/);
});

for (const change of ["cli", "entry", "manifest", "adapter", "catalog", "workspace"]) {
  test("late " + change + " changes prevent a stale capability publication", () => {
    const { root, raw, manifest, entry, run, newCLI, fingerprint, generate, outputs, workspace } = reportFixture();
    const installed = fingerprint(newCLI);
    generate();
    const previous = readFileSync(manifest, "utf8");
    const edited = JSON.stringify({ ...JSON.parse(previous), annotation: "edited while publishing" });
    writeFileSync(raw, JSON.stringify({
      session_id: "saved", resume_match: true, context_preserved: true,
      probed_at: "2026-01-01T00:00:00Z", fingerprint: installed,
    }));

    // Interrupt between fsync of the pending file and its final rename.
    const preload = join(root, "competing-change.cjs");
    writeFileSync(preload, `
      const fs = require("node:fs");
      const { syncBuiltinESMExports } = require("node:module");
      const { openSync, fsyncSync } = fs;
      let pending;
      fs.openSync = (file, ...args) => {
        const fd = openSync(file, ...args);
        if (args[0] === "wx" && String(file).endsWith(".cli-capabilities.pending")) pending = fd;
        return fd;
      };
      fs.fsyncSync = (fd) => {
        fsyncSync(fd);
        if (fd === pending) {
          pending = undefined;
          if (${change === "entry"}) {
            const next = ${JSON.stringify(entry + ".new")};
            fs.writeFileSync(next, "newly selected installation");
            process.env.MESH_CODEX_EXE = next;
          } else if (${change === "workspace"}) {
            const path = ${JSON.stringify(workspace)};
            fs.renameSync(path, path + ".original");
            fs.mkdirSync(path);
            fs.copyFileSync(path + ".original/test-cli.exe", path + "/test-cli.exe");
          } else if (${change === "adapter" || change === "catalog"}) {
            const path = ${JSON.stringify(change === "adapter" ? raw : join(outputs, "event-catalog.json"))};
            fs.renameSync(path, path + ".original");
            fs.copyFileSync(path + ".original", path);
          } else {
            fs.writeFileSync(${JSON.stringify(change === "cli" ? entry : manifest)},
              ${JSON.stringify(change === "cli" ? "replacement" : edited)});
          }
        }
      };
      syncBuiltinESMExports();
    `);
    const result = run({ preload });
    assert.equal(result.status, 1);
    const error = {
      manifest: /CLI_CAPABILITY_MANIFEST_CHANGED/,
      workspace: /Generated directory changed/,
      adapter: /Output changed before replacement/,
      catalog: /Publication candidate changed/,
    }[change];
    assert.match(result.stderr, error ?? /CLI_CHANGED_DURING_PROBE: codex/);
    assert.equal(readFileSync(manifest, "utf8"), change === "manifest" ? edited : previous);
    if (change === "cli") writeFileSync(entry, newCLI);
    if (change === "manifest") {
      assert.match(run().stderr, /PUBLICATION_CONFLICT/);
      const dir = dirname(manifest);
      const marker = readdirSync(dir).find(name => name.endsWith(".ab-write.json"));
      const receipt = JSON.parse(readFileSync(join(dir, marker)));
      assert.equal(receipt.pending, ".cli-capabilities.pending");
      assert.equal(receipt.before.sha256, createHash("sha256").update(previous).digest("hex"));
      // Simulate manual resolution by retaining both pieces of evidence outside assets.
      for (const name of [marker, receipt.pending]) renameSync(join(dir, name), join(root, name));
    }
    assert.equal(generate().verified, true);
    if (change === "manifest") assert.equal(JSON.parse(readFileSync(manifest, "utf8")).annotation, "edited while publishing");
  });
}

for (const directory of ["outputs", "outputs/cli-probes", "docs", "assets", "private/probe-workspace", "private/codex-schema"]) {
  test("capability reporting cannot use redirected " + directory, () => {
    const { root, outputs, run, manifest } = reportFixture();
    const notes = join(root, "docs/cli-capabilities.md");
    const original = readFileSync(notes);
    const catalog = join(outputs, "event-catalog.json");
    const folder = join(root, directory);
    if (directory === "assets") mkdirSync(folder);
    if (directory === "private/codex-schema") {
      mkdirSync(folder);
      writeFileSync(join(folder, "ServerNotification.json"), "{}");
    }
    writeFileSync(catalog, "old");
    const other = join(root, "unrelated");
    renameSync(folder, other);
    symlinkSync(other, folder, "junction");
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /generated directory|escapes/);
    assert.deepEqual(readFileSync(notes), original);
    assert.equal(readFileSync(catalog, "utf8"), "old");
    assert.equal(existsSync(manifest), false);
  });
}

test("an execution receipt must still be current after acquiring the capability lock", () => {
  const { root, run, manifest, generate, fingerprint, newCLI } = reportFixture();
  generate();
  const previous = readFileSync(manifest);
  const path = join(root, "outputs/model-options/execution-live.json");
  writeFileSync(join(root, "scripts/adapter-probe.mjs"), `
    export const executionProbeAgents = ["codex"];
    export function probeAdapterPair() {
      return { agent: "codex", verified: true, fingerprint: ${JSON.stringify(fingerprint(newCLI))},
        probed_at: "2026-01-01T00:00:00Z" };
    }
  `);
  const preload = join(root, "supersede.cjs");
  writeFileSync(preload, `
    const { DatabaseSync } = require("node:sqlite");
    const { writeFileSync } = require("node:fs");
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function(sql) {
      const result = exec.call(this, sql);
      if (sql.includes("BEGIN") && sql.includes("busy_timeout")) {
        writeFileSync(${JSON.stringify(path)}, "other");
      }
      return result;
    };
  `);
  const result = run({ script: "verify-execution-adapters", preload, flags: ["--agents=codex"] });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Publication candidate changed/);
  assert.equal(readFileSync(path, "utf8"), "other");
  assert.deepEqual(readFileSync(manifest), previous);
});

test("a superseded catalog cannot publish its notes or capabilities", () => {
  const { root, manifest, outputs, run } = reportFixture();
  const catalog = join(outputs, "event-catalog.json");
  const notes = join(root, "docs/cli-capabilities.md");
  const original = readFileSync(notes);
  writeFileSync(join(outputs, "codex-sample.jsonl"), '{"method":"first run"}\n');
  const preload = join(root, "supersede.cjs");
  writeFileSync(preload, `
    const fs = require("node:fs");
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === ${JSON.stringify(catalog)}) fs.writeFileSync(to, "other");
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const result = run({ preload });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PUBLICATION_CONFLICT/);
  assert.equal(readFileSync(catalog, "utf8"), "other");
  assert.ok(readdirSync(outputs).some(name => name.endsWith(".ab-write.json")));
  assert.deepEqual(readFileSync(notes), original);
  assert.equal(existsSync(manifest), false);
});

test("a concurrent capability report cannot change the active catalog, notes or manifest", () => {
  const { root, outputs, run, manifest } = reportFixture();
  const notes = join(root, "docs/cli-capabilities.md");
  const original = readFileSync(notes);
  const catalog = join(outputs, "event-catalog.json");
  writeFileSync(catalog, "running");
  using lock = new DatabaseSync(catalog + ".lock.sqlite");
  lock.exec("BEGIN IMMEDIATE");
  const result = run();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /PROBE_ALREADY_RUNNING/);
  assert.deepEqual(readFileSync(notes), original);
  assert.equal(readFileSync(catalog, "utf8"), "running");
  assert.equal(existsSync(manifest), false);
});

test("reading a report cannot create missing probe evidence", () => {
  const { root, run, manifest } = reportFixture();
  const outputs = join(root, "outputs");
  renameSync(outputs, join(root, "other"));
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ENOENT|Missing output directory/);
  assert.equal(existsSync(outputs), false);
  assert.equal(existsSync(manifest), false);
});

for (const file of ["codex-sample.jsonl", "codex-adapter.json"]) {
  test("catalog inputs must be regular files including " + file, () => {
    const { outputs, run, manifest } = reportFixture();
    mkdirSync(join(outputs, file));
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /regular report input/);
    assert.equal(existsSync(join(outputs, "event-catalog.json")), false);
    assert.equal(existsSync(manifest), false);
  });
}
