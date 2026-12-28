import { parseArgs } from "node:util";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import {
  lstatSync,
  readFileSync,
  readdirSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { adapterCapabilities, isNativeSessionId, usesGoogleAcp, workerKinds } from "../src/bridge/agents.mjs";
import { dataHome } from "../src/bridge/paths.mjs";
import { discover, projectRoot } from "../src/bridge/discover.mjs";
import { publishFile, snapshotOutput } from "../src/bridge/file-publication.mjs";
import { ensureGeneratedDirectory } from "./generated-directory.mjs";
import { withProbeOutput } from "./verification-run.mjs";
import { cliFingerprint, cliPackageRoot } from "../src/bridge/probed.mjs";
import { publishCliCapabilities } from "./publish-cli-capabilities.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { cliProbeOutput as dir, cliProbeWorkspace as cwd, isProbeEventName, probeEventName } from "./cli-probe-run.mjs";

/**
 * @typedef {import("../src/bridge/agents.mjs").WorkerKind} WorkerKind
 * @typedef {{source: string, methods?: string[], types?: string[], note?: string}} Declaration
 * @typedef {{generated_at: string, observed: Partial<Record<WorkerKind, string[]>>,
 *   declared: Record<string, Declaration>, examples: Partial<Record<WorkerKind, Record<string, unknown>>>}} Catalog
 */

/** @param {string} path */
function readEvidence(path) {
  if (!lstatSync(path).isFile()) throw new Error("Expected a regular report input: " + path);
  return readFileSync(path, "utf8");
}

// Individual diagnostic lines may be truncated. Preserve the original file
// and keep only complete native frames with a readable label in the catalog.
/** @param {string} line @param {boolean} adapter */
function observation(line, adapter) {
  /** @type {unknown} */
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  if (!isJsonObject(frame) || (adapter && frame.type !== "native")) return;
  const event = frame.type === "native" ? frame.data : frame;
  if (!isJsonObject(event)) return;
  if (event.method === "session/update") {
    const update = isJsonObject(event.params) && event.params.update;
    if (!isJsonObject(update) || !isProbeEventName(update.sessionUpdate)) return;
    return { name: "session/update:" + update.sessionUpdate, example: event };
  }
  const name = probeEventName(event);
  if (!name) return;
  const sample = event.type === "result" || event.type === "turn.completed";
  return { name, example: sample ? event : undefined };
}

/** @param {string} directory @param {WorkerKind} kind */
function observedEvents(directory, kind) {
  /** @type {Set<string>} */
  const names = new Set();
  let example;
  for (const file of readdirSync(directory)) {
    if (!file.startsWith(kind + "-") || !file.endsWith(".jsonl")) continue;
    const adapter = file.endsWith("-adapter.jsonl");
    for (const line of readEvidence(join(directory, file)).split("\n")) {
      if (!line) continue;
      const seen = observation(line, adapter);
      if (!seen) continue;
      names.add(seen.name);
      example ??= seen.example;
    }
  }
  return { names: [...names].sort(), example };
}

/** @param {unknown} schema */
function declaredMethods(schema) {
  /** @type {Set<string>} */
  const methods = new Set();
  const pending = [schema];
  while (pending.length) {
    const node = pending.pop();
    if (node === null || typeof node !== "object") continue;
    for (const child of Object.values(node)) pending.push(child);
    if (!isJsonObject(node) || !isJsonObject(node.properties)) continue;
    const method = node.properties.method;
    if (!isJsonObject(method)) continue;
    if (isProbeEventName(method.const)) methods.add(method.const);
    if (Array.isArray(method.enum))
      for (const member of method.enum) if (isProbeEventName(member)) methods.add(member);
  }
  return [...methods].sort();
}

/** @param {WorkerKind} kind @param {unknown} evidence @param {string | null} fingerprint */
function verifiedAt(kind, evidence, fingerprint) {
  if (!fingerprint || !isJsonObject(evidence) || evidence.fingerprint !== fingerprint) return null;
  const { session_id: id, probed_at: time } = evidence;
  if (!isNativeSessionId(id) ||
      typeof time !== "string" || !Number.isFinite(Date.parse(time)) ||
      evidence.resume_match !== true || evidence.context_preserved !== true ||
      evidence.error != null || evidence.cleanup_error != null) return null;

  // The original probe stored the fingerprint and resume checks without
  // explicit tool evidence. A supplied identity may never contradict them.
  const sessions = [
    evidence.resumed_id,
    isJsonObject(evidence.fresh) ? evidence.fresh.session_id : undefined,
    isJsonObject(evidence.resumed) ? evidence.resumed.session_id : undefined,
  ];
  if ("verified" in evidence || "tool_verified" in evidence) {
    if (evidence.verified !== true || evidence.tool_verified !== true ||
        evidence.kind !== kind || sessions.some((session) => session !== id)) return null;
  } else if ((evidence.kind !== undefined && evidence.kind !== kind) ||
             sessions.some((session) => session !== undefined && session !== id)) return null;
  return time;
}

/** @param {import("./verification-run.mjs").VerificationWriter} writer */
function generateReport(writer) {
  const docs = ensureGeneratedDirectory(projectRoot, "docs", { create: false });
  const inputs = [cwd, join(projectRoot, "assets")].filter(path => existsSync(path))
    .map(path => ensureGeneratedDirectory(projectRoot, path, { create: false }).assertCurrent);
  const reportKinds = workerKinds.filter((kind) => !usesGoogleAcp(kind));
  /** @type {Catalog} */
  const catalog = {
    generated_at: new Date().toISOString(),
    observed: {},
    declared: {},
    examples: {},
  };
  for (const kind of reportKinds) {
    const { names, example } = observedEvents(dir, kind);
    catalog.observed[kind] = names;
    catalog.examples[kind] = example;
  }
  const schema = join(
    projectRoot,
    "private/codex-schema/ServerNotification.json",
  );
  if (existsSync(schema)) {
    ensureGeneratedDirectory(projectRoot, "private/codex-schema", { create: false });
    catalog.declared.codex_app_server = {
      source:
        "local codex app-server generate-json-schema, ServerNotification.json",
      methods: declaredMethods(JSON.parse(readEvidence(schema))),
    };
  }
  catalog.declared.dsh_headless = {
    source: "installed dsh-headless/lib/json-stream-*.js",
    types: [
      "session",
      "status",
      "thinking",
      "text",
      "tool_start",
      "tool_end",
      "usage",
      "error",
      "final",
    ],
  };
  catalog.declared.kimi_print = {
    source: "installed PromptJsonWriter and CLI metadata writer",
    types: [
      "system.version",
      "session.resume_hint",
      "assistant (role)",
      "tool (role)",
      "hook/goal metadata when requested",
    ],
  };
  catalog.declared.cursor_headless = {
    source:
      "installed CLI help, actual JSONL samples; newer event types remain native references",
    types: ["system", "user", "thinking", "assistant", "tool_call", "result"],
  };
  const specs = discover({ cwd });
  const entry = specs.dsh.available && specs.dsh.args[0];
  const dsh = entry && cliPackageRoot(entry, "@deepseek-ai/dsh");
  for (const [kind, source] of /** @type {const} */ ([
    ["dsh", dsh && join(dsh, "node_modules/@agentclientprotocol/sdk/dist/schema/types.gen.d.ts")],
    ["kimi", specs.kimi.available && specs.kimi.args[0]],
  ])) {
    if (!source || !existsSync(source)) continue;
    /** @type {Set<string>} */
    const types = new Set();
    for (const [, name] of readFileSync(source, "utf8").matchAll(/sessionUpdate:\s*"([a-z_]+)"/g))
      if (name) types.add(name);
    catalog.declared[`${kind}_acp`] = {
      source,
      types: [...types].sort(),
      note: "Installed protocol union; observed is separate. An unknown variant remains a raw native reference, not a claimed adapter feature.",
    };
  }
  // Only the observed list belongs to the generator. Historical results and
  // protocol notes are maintained directly in the checked-in document.
  /** @param {string} text */
  function observedSection(text) {
    const start = "<!-- observed-cli-events -->";
    const end = "<!-- /observed-cli-events -->";
    const i = text.indexOf(start), j = text.indexOf(end);
    if (i < 0 || j < i || text.lastIndexOf(start) !== i || text.lastIndexOf(end) !== j)
      throw new Error("INVALID_CLI_EVENT_SECTION");
    const newline = text.includes("\r\n") ? "\r\n" : "\n";
    /** @param {string} event */
    const code = (event) => "<code>" + event.replace(/[\r\n]+/g, " ")
      .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "</code>";
    const rows = Object.entries(catalog.observed).map(([kind, events]) =>
      "- " + kind + " 实测：" + events.map(code).join(", "));
    return [text.slice(0, i + start.length), "", ...rows, "", text.slice(j)].join(newline);
  }
  /** @type {import("./publish-cli-capabilities.mjs").Proposals} */
  const proposals = {};
  for (const kind of reportKinds) {
    const path = join(dir, `${kind}-adapter.json`);
    // Historical frames are observations. Only an adapter verdict can
    // enable a worker, so retain its revision until the claim is committed.
    const { exists, bytes, assertCurrent } = snapshotOutput(path, { allowMissing: true });
    if (exists && !bytes) throw new Error("Expected a regular report input: " + path);
    inputs.push(assertCurrent);
    const r = bytes ? JSON.parse(bytes.toString("utf8")) : {};
    const fingerprint = cliFingerprint(specs[kind]);
    const probed_at = verifiedAt(kind, r, fingerprint);
    const { persistent, token_delta, interrupt, usage = "native_tokens" } = adapterCapabilities(kind);
    const capabilities = { persistent, token_delta, interrupt, usage };
    proposals[kind] = probed_at && fingerprint
      ? { verified: true, fingerprint, ...capabilities, probed_at }
      : { verified: false, fingerprint, ...capabilities, probed_at: null };
  }
  docs.assertCurrent();
  const notes = join(docs.path, "cli-capabilities.md");
  const original = readEvidence(notes);
  const updated = observedSection(original);
  /** @returns {undefined} */
  function checkInputs() {
    for (const check of inputs) check();
  }
  const checkCatalog = writer.publish(catalog, { beforeReplace: checkInputs });
  /** @returns {undefined} */
  function checkEvidence() {
    checkCatalog();
    checkInputs();
  }
  if (updated !== original) {
    publishFile(notes, updated, undefined, {
      checkOutput: docs.assertCurrent,
      beforeReplace() {
        if (readEvidence(notes) !== original)
          throw new Error("CLI_EVENT_SECTION_CHANGED");
        checkEvidence();
      },
    });
  }
  publishCliCapabilities(dataHome, proposals, { checkEvidence });
  console.log(
    JSON.stringify({
      observed: catalog.observed,
      codex_declared_count: catalog.declared.codex_app_server?.methods?.length,
    }),
  );
}

if (isDirectRun(import.meta)) {
  parseArgs();
  // Do not manufacture an empty evidence tree when probes have never run.
  ensureGeneratedDirectory(projectRoot, dir, { create: false });
  const catalog = join(dir, "event-catalog.json");
  await withProbeOutput(projectRoot, catalog, async (writer) => {
    generateReport(writer);
  });
}
