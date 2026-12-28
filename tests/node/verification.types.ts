import { loadDesktopQaBridgeFunction, withDesktopQaTarget, verifyDesktopQaBridge, verifyDesktopQaRuntime, verifyDesktopQaWindow } from "../../scripts/desktop-qa-target.mjs";
import { closeDesktopQaResources, completeDesktopQaReport, desktopRendererLog, runDesktopQaPhases } from "../../scripts/desktop-qa-report.mjs";
import { withFixtureCall } from "../../scripts/desktop-qa-fixture.mjs";
import { readDesktopDebugEndpoint, waitForDesktopCollaboration } from "../../scripts/desktop-qa-cdp.mjs";
import type { installDesignBridge } from "../../scripts/desktop-qa-design.mjs";
import { createDesktopInput, type InputReceipt } from "../../scripts/desktop-qa-input.mjs";
import { verifyDesktopReplay } from "../../scripts/desktop-qa-replay.mjs";
import { verifyDisplaySettings } from "../../scripts/desktop-qa-settings.mjs";
import { captureScreenshot, saveScreenshot } from "../../scripts/browser-run.mjs";
import { probeAdapterPair } from "../../scripts/adapter-probe.mjs";
import { createModelCatalog } from "../../src/bridge/execution-options.mjs";
import { oneShotArgs } from "../../scripts/cli-probe-arguments.mjs";
import { oneShotReply, runOneShot, sendProbe } from "../../scripts/cli-probe-process.mjs";
import { cliKinds } from "../../src/bridge/discover.mjs";
import { createProbeDiscovery, withProbeRecord } from "../../scripts/cli-probe-run.mjs";
import type { WorkerKind } from "../../src/bridge/agents.mjs";
import { publishCliCapabilities } from "../../scripts/publish-cli-capabilities.mjs";
import { verifyAgentStop } from "../../scripts/verify-real-stop.mjs";
import { publishGeneratedFiles } from "../../scripts/generated-files.mjs";
import { createVerificationWriter, runWithReport, saveProbeEvidence } from "../../scripts/verification-run.mjs";
import { verificationOptions } from "../../scripts/verification-options.mjs";

declare const note: ReturnType<typeof installDesignBridge>;
for (const [method, params] of note.drain()) {
  if (method === "send") params.body.toUpperCase();
  if (method === "stop") {
    params.collab_id.toUpperCase();
    // @ts-expect-error A recorded stop is never a dispatch.
    params.body;
  }
}
note.handlers.taskEvents = async ({ task_id }) => ({ events: [], has_older: task_id !== 0 });
// @ts-expect-error A capabilities response is not a command page.
note.handlers.taskEvents = async () => ({ cursor: { available: true } });
// @ts-expect-error The read identifier belongs to taskEvents and cancelTaskEvents, not selected.
note.handlers.selected = async ({ read_id }) => ({ ok: true, read_id });
// @ts-expect-error The renderer must receive an epoch for the newly created round.
note.handlers.create = async () => ({ id: "test" });
// @ts-expect-error Even fixture updates carry an explicit connection state.
note.update({ type: "connection" });

const image = { path: "output", content: Buffer.alloc(1) };
const deferred = async () => {};
// @ts-expect-error Both source checks must end before the image replacements.
publishGeneratedFiles([image, image], { checkSource: deferred });
// @ts-expect-error Repeated publications require the writer that owns the current revision.
void runWithReport("raw", {}, async () => ({}));
// @ts-expect-error The output directory must be checked before writing.
createVerificationWriter("out", deferred);
// @ts-expect-error A report cannot publish while its evidence is still being checked.
createVerificationWriter("out").publish({}, { beforeReplace: deferred });
// @ts-expect-error The final check runs synchronously after the asynchronous work.
void runWithReport(createVerificationWriter("out"), {}, async () => ({}), { beforeSuccess: deferred });

saveProbeEvidence(() => {}, "failed", undefined);
// @ts-expect-error The report writer must finish before the evidence lock is released.
saveProbeEvidence(async () => {}, "failed");
// @ts-expect-error Diagnostics must have passed through verificationError.
saveProbeEvidence(() => {}, new Error());

const diagnostic = verificationOptions({ allowed: cliKinds, defaults: ["claude"] });
const discover = createProbeDiscovery();
discover(() => undefined).specs[diagnostic.selected[0]].available;
// @ts-expect-error Discovery requires a synchronous receipt check.
discover(deferred);
// @ts-expect-error Only discovered CLI profiles can be probed.
verificationOptions({ allowed: cliKinds, defaults: ["reviewer"] });
// @ts-expect-error Discovery-only CLI selections cannot start mesh work.
diagnostic.selected satisfies readonly WorkerKind[];

const standard = verificationOptions({ defaults: ["dsh"] });
const workers: readonly WorkerKind[] = standard.selected;
workers.includes("kimi");
standard.selected[0].toUpperCase();
// @ts-expect-error A discovery-only CLI is not a registered worker.
verificationOptions({ defaults: ["claude"] });
// @ts-expect-error A verified selection is an immutable snapshot.
standard.selected.push("cursor");

const probe = verificationOptions({ allowed: ["claude", "codex"], defaults: ["claude"] });
probe.selected.includes("claude");
// @ts-expect-error Explicit suite defaults must come from that suite's allowlist.
verificationOptions({ allowed: ["codex", "cursor"], defaults: ["dsh"] });
// @ts-expect-error A narrower suite keeps its selected type.
probe.selected.includes("kimi");
// @ts-expect-error The focus must be from the same suite.
probe.focus satisfies "dsh" | undefined;
// @ts-expect-error Verification options must not enable an invocation with a string.
verificationOptions({ allowLive: "true" });

const evidence = { checkEvidence: () => undefined };
// @ts-expect-error A capability write requires a report authority.
publishCliCapabilities("root", {});
// @ts-expect-error Evidence must be current before the replacement returns.
publishCliCapabilities("root", {}, { checkEvidence: deferred });
publishCliCapabilities("root", { codex: { verified: true, fingerprint: "id", probed_at: "time", extra: {} } }, evidence);
publishCliCapabilities("root", { dsh: { verified: false, fingerprint: null, probed_at: null } }, evidence);
// @ts-expect-error A verified proposal needs a fingerprint.
publishCliCapabilities("root", { codex: { verified: true, probed_at: "time" } }, evidence);
// @ts-expect-error A verified proposal needs a probe time.
publishCliCapabilities("root", { codex: { verified: true, fingerprint: "id" } }, evidence);
// @ts-expect-error Only a registered worker can receive verified capabilities.
publishCliCapabilities("root", { reviewer: { verified: true, fingerprint: "id", probed_at: "time" } }, evidence);

await withProbeRecord("claude", "version", async (record) => {
  record.append({ raw: true });
  record.finish({ verified: false }, []);
  // @ts-expect-error Probe errors must already be safe text before publication.
  record.finish({ error: new Error() });
  // @ts-expect-error Cleanup failures share the diagnostic format.
  record.finish({ cleanup_error: false });
});
// @ts-expect-error A diagnostic record needs a supported CLI.
await withProbeRecord("reviewer", "version", async () => {});
// @ts-expect-error Probe file names are restricted to registered labels.
await withProbeRecord("codex", "../other", async () => {});
const args = oneShotArgs("codex", "task", { sessionId: "id" });
// @ts-expect-error Native session identities are opaque strings.
oneShotArgs("dsh", "task", { sessionId: 7 });
const options = { cwd: "project", timeout: 1000, roots: new Set<number>() };
const raw = await runOneShot({ command: "node" }, args, options);
// @ts-expect-error Unavailable executables cannot be launched.
await runOneShot({ command: null }, args, options);
// @ts-expect-error Parsed JSONL is not automatically a provider reply.
raw.events[0]?.event.session_id;
oneShotReply("codex", raw).sessionId?.trim();
// @ts-expect-error An adapter must return a verified session along with its text.
await sendProbe({ send: async () => ({ text: "answer" }) }, "request", 1000);

const inputs = { cwd: "project", specs: {}, assertCurrent: () => undefined };
// @ts-expect-error Model probes cannot run with only a directory string.
await probeAdapterPair("codex", { cwd: "project", specs: {} });
const modelCatalog = createModelCatalog();
const pair = await probeAdapterPair("cursor", { ...inputs, modelCatalog });
if (pair.verified) {
  publishCliCapabilities("root", { cursor: {
    verified: pair.verified, probed_at: pair.probed_at, fingerprint: pair.fingerprint,
  } }, evidence);
} else {
  // @ts-expect-error Failed cleanup or incomplete evidence has no fingerprint.
  pair.fingerprint;
}
// @ts-expect-error A caller must check the verdict before using the receipt.
pair.probed_at;
await probeAdapterPair("dsh", { ...inputs, onEvent(event) {
  if (event.type === "tool") event.data.command;
  // @ts-expect-error Only an execution event vouches for requested parameters.
  event.data.requested;
} });
// @ts-expect-error These model probes are not defined for ACP workers.
await probeAdapterPair("dsh", { ...inputs, modelCatalog });
// @ts-expect-error The model catalog must offer cleanup.
await probeAdapterPair("codex", { ...inputs, modelCatalog: { query: modelCatalog.query } });
// @ts-expect-error The adapter API requires pinned discovery input.
await probeAdapterPair("codex", { cwd: "project", assertCurrent: () => undefined });

declare const stopCall: Parameters<typeof verifyAgentStop>[0]["call"];
const stopArgs = { call: stopCall, workspace: { path: "project", assertCurrent: () => undefined } };
// @ts-expect-error A path without a directory identity cannot authorize dispatch.
await verifyAgentStop({ call: stopCall, dir: "project", agent: "dsh" });
// @ts-expect-error The workspace check must finish before dispatch.
await verifyAgentStop({ ...stopArgs, agent: "dsh", workspace: { path: "project", assertCurrent: deferred } });
const stopped = await verifyAgentStop({ ...stopArgs, agent: "dsh" });
stopped.ok satisfies true;
// @ts-expect-error Only registered workers can own a stop test.
await verifyAgentStop({ ...stopArgs, agent: "reviewer" });
// @ts-expect-error PID ancestry needs actual parent columns.
await verifyAgentStop({ ...stopArgs, agent: "dsh", snapshot: async () => [{ ProcessId: 3 }] });
// @ts-expect-error Epoch numbers are mandatory numeric values when present.
await stopCall("stop", { collab_id: "c", epoch: "1" });
// @ts-expect-error A verifier never shuts down an existing service.
await stopCall("shutdown", { cancel: true });

declare const displayPage: import("playwright").Page;
captureScreenshot(displayPage, { fullPage: true, timeout: 3000 });
const captureReport = createVerificationWriter("report.json");
captureReport.publish({}) satisfies () => undefined;
await saveScreenshot(displayPage, captureReport.attachment("sample.png"));
// @ts-expect-error A filename cannot prove a screenshot still belongs to the run.
await saveScreenshot(displayPage, "sample.png");
const unsafeCapture = { animations: "disabled" as const, path: "existing.png" };
// @ts-expect-error Even a named options bag cannot send a path to Playwright.
captureScreenshot(displayPage, unsafeCapture);
await verifyDisplaySettings(displayPage, (threshold) => threshold.fill("15"));
// @ts-expect-error The settings callback gets a locator, not the whole page.
await verifyDisplaySettings(displayPage, (threshold) => threshold.goto("file:///invalid"));
const debug = await readDesktopDebugEndpoint(process.pid, { signal: new AbortController().signal });
debug.startsWith("ws://");
// @ts-expect-error listener filters require a numeric process identifier
await readDesktopDebugEndpoint("42");
// @ts-expect-error an HTTP endpoint does not provide a renderer snapshot
await waitForDesktopCollaboration(debug, "active");
const replay = {
  outputName: "qa", prefix: "qa-", errorField: "errors",
  verify: async () => ({ checks: ["complete"] }),
} as const;
await verifyDesktopReplay(replay);
// @ts-expect-error replay events must come from a complete fixture envelope
await verifyDesktopReplay({ ...replay, events: () => [{ id: "partial" }] });
// @ts-expect-error replay checks must return evidence
await verifyDesktopReplay({ ...replay, verify: async () => {} });
// @ts-expect-error keep the renderer field out of the target identity
await verifyDesktopReplay({ ...replay, errorField: "app" });
const renderer = desktopRendererLog();
// @ts-expect-error watch requires a Playwright page
renderer.watch({});
// @ts-expect-error renderer errors are collected by the watcher
renderer.errors.push("unexpected");
completeDesktopQaReport({ writer: createVerificationWriter("report.json") }, { errors: renderer.errors }, { renderer });
const cleanupErrors = await closeDesktopQaResources([() => {}, async () => {}], () => {});
// @ts-expect-error Cleanup must be deferred until its ordered stage.
await closeDesktopQaResources(Promise.resolve());
// @ts-expect-error A close operation can throw an arbitrary reason.
cleanupErrors[0]?.message;
const run = await runDesktopQaPhases([{ phase: "app", run: () => ({ cleanupErrors }) }]);
if (run.phases[0]?.status === "skipped") run.phases[0].blocked_by.trim();
// @ts-expect-error A phase cannot claim success without returning its cleanup status.
await runDesktopQaPhases([{ phase: "app", run: async () => ({ result: {} }) }]);
completeDesktopQaReport({ writer: createVerificationWriter("report.json") }, { count: 1 }, run).ok satisfies true;
// @ts-expect-error A bare reason cannot distinguish a thrown undefined from success.
completeDesktopQaReport({ writer: createVerificationWriter("report.json") }, {}, { failure: new Error() });
// @ts-expect-error The report cannot remove an arbitrary path.
completeDesktopQaReport({ writer: createVerificationWriter("report.json") }, {}, { workspace: "fixture" });
// @ts-expect-error Only the two documented cleanup keys are supported.
completeDesktopQaReport({ writer: createVerificationWriter("report.json") }, {}, { cleanupField: "error" });

const target = await withDesktopQaTarget({ outputName: "qa" }, async (selected) => selected);
target.writer.path.toUpperCase();
completeDesktopQaReport(target, {});
// @ts-expect-error Passing a path alone drops the selected application's evidence.
completeDesktopQaReport(target.writer.path, {});
declare const desktopApp: import("playwright").ElectronApplication;
const verified = await verifyDesktopQaWindow(target, desktopApp, displayPage, {});
await verified.nativeWindow.evaluate((window) => window.getBounds());
const receipts: InputReceipt[] = [];
const physical = createDesktopInput(verified, receipts);
await physical.dock("Down");
await physical.inspect(target.writer.attachment("window.png"));
// @ts-expect-error A native helper cannot write directly to a report path.
await physical.inspect("window.png");
// @ts-expect-error A button release outside the ball uses the edge or a position.
await physical.dock("Up");
// @ts-expect-error Physical coordinates must be numeric.
await physical.move("27", 30);
// @ts-expect-error Wheel input needs the target HWND, process ID and signed increment.
receipts.push({ action: "Wheel", X: 4, Y: 2, ok: true, at: "time" });
// @ts-expect-error Only a verified window can own an input session.
createDesktopInput({ page: displayPage, app: desktopApp }, []);
// @ts-expect-error An Electron window is not a renderer page.
await verified.nativeWindow.evaluate((window) => window.locator(".note"));
// @ts-expect-error A page handle cannot substitute for the application.
await verifyDesktopQaWindow(target, displayPage, displayPage, {});
// @ts-expect-error Every desktop run needs an explicit suite output.
await withDesktopQaTarget({ args: [] }, async () => {});
// @ts-expect-error Launcher capability checks cannot be enabled with a string.
await withDesktopQaTarget({ outputName: "qa", requireTargetLauncher: "true" }, async () => {});
const startDaemon = await loadDesktopQaBridgeFunction(target, "daemon.mjs", "startDaemon");
declare const fixture: Awaited<ReturnType<typeof startDaemon>>;
// @ts-expect-error An observer cannot install a replacement on the shared journal.
fixture.journal.commandHistory = fixture.journal.commandHistory;
// @ts-expect-error Use withFixtureCall so the next scenario gets the original engine.
fixture.engine.get = fixture.engine.get;
// @ts-expect-error A different engine cannot be attached to a running fixture.
fixture.engine = fixture.engine;
await withFixtureCall(fixture.journal, "commandHistory", ({ task_id }, proceed) => {
  task_id satisfies string | number;
  return proceed();
}, async () => {});
// @ts-expect-error Delaying a read requires holding its RPC reply. The journal is synchronous.
await withFixtureCall(fixture.journal, "commandHistory", async (_, proceed) => proceed(), async () => {});
await withFixtureCall(fixture.engine, "send", (request, proceed) => {
  request.body.toUpperCase();
  // @ts-expect-error the intercepted request does not include review controls
  request.reviewId;
  return proceed();
}, async () => {});
await withFixtureCall(fixture.engine, "get", (id, proceed) => {
  id?.toUpperCase();
  return proceed();
}, async () => {});
await withFixtureCall(fixture.journal, "history", (_options, proceed) => proceed(), async () => {});
// @ts-expect-error a fake dispatch must produce a valid receipt
await withFixtureCall(fixture.engine, "send", () => ({}), async () => {});
// @ts-expect-error The dynamic bridge has the same daemon options as its actual export.
await startDaemon({ home: 42 });
// @ts-expect-error Only named exports of the requested module may be used.
await loadDesktopQaBridgeFunction(target, "daemon.mjs", "uiPipeFor");
// @ts-expect-error The selected launcher comes from the target bridge.
await loadDesktopQaBridgeFunction(target, "../ui-launcher.mjs", "uiLauncher");
// @ts-expect-error A live build identity check requires an authenticated fixture endpoint.
await verifyDesktopQaBridge(target, { url: "http://localhost" }, {});
// @ts-expect-error The renderer alone cannot prove process identity.
verifyDesktopQaRuntime(target, { version: "1", electron: "42" }, {});

// @ts-expect-error QA cannot treat a static export as an executable entry point.
await loadDesktopQaBridgeFunction(target, "paths.mjs", "dataHome");
