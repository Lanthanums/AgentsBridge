import { isCreateReceipt } from "../../src/bridge/completion.mjs";
import { registerDesktopIpc } from "../../src/desktop/ipc-host.mjs";
import { createDesktopTransport } from "../../src/desktop/desktop-transport.mjs";
import { createDesktopReplay } from "../../src/desktop/replay.mjs";
import { createLiveSubscription } from "../../src/desktop/live-subscription.mjs";
import { beginHistoryRead, createDesktopReads } from "../../src/desktop/desktop-reads.mjs";
import type { DesktopParams, SessionResults } from "../../src/desktop/renderer-api";

declare const reads: ReturnType<typeof createDesktopReads>;
declare const page: DesktopParams["taskEvents"];
const commands: import("../../src/desktop/renderer-api").DesktopResults["taskEvents"] =
  await reads.handlers.taskEvents(page);
commands.before?.toFixed();
commands.events[0]?.seq.toFixed();
reads.handlers.taskEvents({ task_id: "legacy" });
const catalog: import("../../src/desktop/renderer-api").DesktopResults["modelOptions"] =
  await reads.handlers.modelOptions({ to: "dsh" });
catalog.models?.[0]?.label.toUpperCase();
reads.handlers.cancelModelOptions({ read_id: "current" });
const tools: import("../../src/desktop/renderer-api").CliAvailability =
  await reads.handlers.capabilities({ cwd: "workspace" });
tools.dsh?.available?.valueOf();
const reference: string | null = await reads.handlers.readRef({ path: "log", missing_as_null: true });
reference?.trim();
const opened: number = await reads.withVerifiedArtifact("file", (path) => path.length);
opened.toFixed();
const openedAsync: Promise<number> = reads.withVerifiedArtifact("file", async (path) => path.length);
void openedAsync;
const navigation = beginHistoryRead({ offset: 4 });
const next = await navigation.run(async (signal) => {
  signal.throwIfAborted();
  return navigation.offset + 1;
});
next.toFixed();
// @ts-expect-error A command page must identify a task even on legacy callers.
reads.handlers.taskEvents({ read_id: "unknown" });
// @ts-expect-error Model cancellation requires the read identity.
reads.handlers.cancelModelOptions({});
// @ts-expect-error The note cannot force a refresh of the bridge model probe.
reads.handlers.modelOptions({ to: "dsh", refresh: true });
// @ts-expect-error The file opener receives a verified path only.
reads.withVerifiedArtifact("file", (path: number) => path);
// @ts-expect-error Navigation waiters observe completion without a payload.
navigation.resolve({ offset: 3 });

declare const stream: ReturnType<typeof createLiveSubscription>;
stream.start();
stream.cursor?.toFixed();
// @ts-expect-error Only accepted events can move the subscription cursor.
stream.cursor = 123;
// @ts-expect-error A renderer cannot make itself connected.
stream.connected = true;

declare const replay: ReturnType<typeof createDesktopReplay>;
replay.advance({ count: 2 }, (event) => event.seq.toFixed());
replay.stop({ collab_id: "example", epoch: 1 })?.time.toUpperCase();
// @ts-expect-error A repeated stop does not allocate another event.
replay.stop({ collab_id: "example", epoch: 1 }).time.toUpperCase();
replay.restore() satisfies boolean;
// @ts-expect-error Simulating a stop requires a collaboration and an epoch.
replay.stop({ collab_id: "example" });
// @ts-expect-error Replay does not provide any live bridge actions.
replay.send("example");

declare const controlReply: unknown;
if (isCreateReceipt(controlReply)) {
  const scope: Pick<DesktopParams["send"], "collab_id" | "epoch"> = {
    collab_id: controlReply.id, epoch: controlReply.epoch,
  };
  void scope;
  // @ts-expect-error First dispatch cannot assume the bridge returned a full snapshot.
  controlReply.tasks;
}

const transport = createDesktopTransport();
await transport.ensureBridge();
await transport.subscribe(10, (event) => event.seq.toFixed());
await transport.call("history", {}, { signal: new AbortController().signal });
type DesktopRpc = Parameters<typeof transport.call>[0];
declare const method: DesktopRpc;
const serverMethod: keyof import("../../src/bridge/bridge-rpc.mjs").RpcRequests = method;
void serverMethod;
declare const payload: DesktopParams;
transport.call("history");
transport.call("collaborations");
transport.call("capabilities");
declare const mixed: "stop" | "send";
// @ts-expect-error A payload must apply to the method actually being dispatched.
transport.call(mixed, payload.stop);
transport.call("send", payload.send);
transport.call("stop", payload.stop);
transport.call("artifact", { event_id: "a", collab_id: null });
transport.call("taskEvents", { task_id: 0, before: 10 });
transport.call("uiClosed", { collab_id: "round" });
transport.call("modelOptions", { to: "dsh" });
// @ts-expect-error A dispatch needs the request recorded by the note.
transport.call("send");
// @ts-expect-error Closing requires an actual collaboration id.
transport.call("uiClosed", { collab_id: null });
// @ts-expect-error An artifact lookup is by delivery event, not task.
transport.call("artifact", { task_id: "t" });
// @ts-expect-error Query positions must be numeric.
transport.call("history", { before: "3" });
// @ts-expect-error A directory query uses an offset, not a history cursor.
transport.call("collaborations", { before: 3 });
// @ts-expect-error The desktop cannot force a fresh model probe through its transport.
transport.call("modelOptions", { to: "dsh", refresh: true });
// @ts-expect-error A local read identity must not be sent with a model query.
transport.call("modelOptions", payload.modelOptions);
// @ts-expect-error The missing-file fallback belongs to the local replay.
transport.call("readRef", payload.readRef);
// @ts-expect-error The owner in a detail is not the RPC task authority.
transport.call("taskEvents", { task_id: 0, collab_id: "other" });
// @ts-expect-error Passing the renderer's complete request would leak the read ID.
transport.call("taskEvents", payload.taskEvents);
// @ts-expect-error A recorded boolean is not a task lookup key.
transport.call("taskEvents", { task_id: false });
// @ts-expect-error The desktop cannot send review arguments as a stop request.
transport.call("stop", { accept: true });
// @ts-expect-error A capability query cannot choose an executable.
transport.call("capabilities", { exe: "ignored" });
// @ts-expect-error The desktop client does not expose process binding.
transport.scopeForProcess("dsh");
// @ts-expect-error The bridge connector has to provide both calls and subscriptions.
createDesktopTransport(async () => ({ call: async () => null }));
// @ts-expect-error Subscription cursors are sequence numbers.
transport.subscribe("10", () => {});

// @ts-expect-error Process grants cannot be acquired through a generic desktop call either.
transport.call("scopeForProcess", {});
// @ts-expect-error Local-only actions are never forwarded as desktop RPCs.
transport.call("cancelTaskEvents", { read_id: "test" });
// @ts-expect-error Shutdown is not part of the desktop request surface.
transport.call("shutdown", {});

// The route table decides who implements a method, including replay-only
// actions that must also be present while running live.
type Options = import("../../src/desktop/request-contract.mjs").RequestOptions<DesktopParams, SessionResults>;
declare const actions: Options;
declare const selected: DesktopParams["selected"];
const selectedReceipt: { ok: true } = await actions.handlers.selected(selected);
const navigationReceipt: { ok: true } = await actions.handlers.historyPage({ direction: "latest" });
const listed = await actions.handlers.historyIndex({ direction: "older" });
listed?.items[0]?.id.toUpperCase();
const replayStop: { state: "stopped" } = await actions.handlers.stop({ collab_id: "test", epoch: 1 });
void [selectedReceipt, navigationReceipt, replayStop];
// @ts-expect-error A session page must acknowledge a successful selection.
const noSelection: Options["handlers"]["selected"] = async () => undefined;
// @ts-expect-error A status reply cannot substitute a page.
const noIndex: Options["handlers"]["historyIndex"] = () => ({ ok: true });
// @ts-expect-error Failed cancellation is a rejection, never a negative acknowledgement.
const noCancel: Options["handlers"]["cancelTaskEvents"] = () => ({ ok: false });
// @ts-expect-error The handler must return verified reference text or null.
const noReference: Options["handlers"]["readRef"] = () => ({ text: "value" });
// @ts-expect-error Replay advances report the number of events.
const noCount: Options["handlers"]["replayNext"] = () => ({ count: "zero" });
void [noSelection, noIndex, noCancel, noReference, noCount];
actions.handlers.capabilities({});
// @ts-expect-error Availability reads must observe the window lifetime.
actions.forward("capabilities", {});
const replayed = await actions.handlers.replayNext({});
replayed.count.toFixed();
actions.forward("stop", { collab_id: "test", epoch: 1 });
actions.forward("send", { collab_id: "test", epoch: 1, to: "agent", body: "body", id: "message" });
// @ts-expect-error A stop scope alone is not a send payload.
actions.forward("send", { collab_id: "test", epoch: 1 });
// @ts-expect-error Live bridge dispatch cannot reach the QA-only replay advance.
actions.forward("replayNext", {});
// @ts-expect-error Selection is local to the note, including in live mode.
actions.forward("selected", selected);
// @ts-expect-error Session-local methods do not include sending a real task.
actions.handlers.send;
// @ts-expect-error Page handlers receive the direction for that page.
actions.handlers.historyIndex({ direction: "latest" });
// @ts-expect-error Session selection requires a collaboration id.
actions.handlers.selected({ collab_id: "test" });
declare const withoutStop: Omit<Options["handlers"], "stop">;
// @ts-expect-error Stop also needs its replay handler.
const missing: Options["handlers"] = withoutStop;
void missing;

type Session = ReturnType<typeof import("../../src/desktop/collaboration-session.mjs").createDesktopSession>;
type SessionOptions = Parameters<typeof import("../../src/desktop/collaboration-session.mjs").createDesktopSession>[0];
declare const session: Session;
declare const owner: SessionOptions;
const snapshot: import("../../src/desktop/renderer-api").DesktopSnapshot = await session.requestSnapshot();
owner.publish(snapshot);
owner.publish({ type: "command-events", selected: "c", collab_id: "c", events: [] });
const active: AbortSignal = session.signal;
const consumed: number = await session.withVerifiedArtifact("file", (path) => path.length);
void [active, consumed];
// @ts-expect-error A command batch is always tied to a selected collaboration.
owner.publish({ type: "command-events", events: [] });
// @ts-expect-error Window metadata does not identify a page.
owner.publish({ type: "history-index", docked: true });
// @ts-expect-error The desktop owner is given a transport, not arbitrary RPC methods.
owner.transport.call("shutdown", {});
// @ts-expect-error A session never exposes its mutable pending page or publication cursor.
session.pendingPage;

// Host acceptance is checked at registration. The renderer only sees the
// values Electron resolves, regardless of the handler's execution time.
declare const ipcMain: Parameters<typeof registerDesktopIpc>[0];
declare const handlers: Parameters<typeof registerDesktopIpc>[1];
declare const currentFrame: Parameters<typeof registerDesktopIpc>[2];
registerDesktopIpc(ipcMain, handlers, currentFrame);
// @ts-expect-error Registration needs a live source of the trusted main frame.
registerDesktopIpc(ipcMain, handlers);
// @ts-expect-error The owner is the current web contents, not a fixed process id.
registerDesktopIpc(ipcMain, handlers, () => 1);
// @ts-expect-error Registration requires every invoke channel as well as window actions.
registerDesktopIpc(ipcMain, { window() {} }, currentFrame);
// @ts-expect-error The outgoing update stream is never a renderer command.
registerDesktopIpc(ipcMain, { ...handlers, update() {} }, currentFrame);

// @ts-expect-error A window update cannot serve as the bootstrap snapshot.
registerDesktopIpc(ipcMain, { ...handlers, snapshot: async () => ({ type: "window" }) }, currentFrame);
// @ts-expect-error A preview cannot return an application command receipt.
registerDesktopIpc(ipcMain, { ...handlers, dockPreview: async () => ({ ok: true }) }, currentFrame);
// @ts-expect-error Declining a drag returns no receipt. A start receipt is affirmative.
registerDesktopIpc(ipcMain, { ...handlers, dragStart: () => ({ started: false }) }, currentFrame);
// @ts-expect-error The final drag receipt needs movement even after cancellation.
registerDesktopIpc(ipcMain, { ...handlers, dragEnd: async () => ({ started: true }) }, currentFrame);
// @ts-expect-error Clipboard acceptance is a boolean, never the text itself.
registerDesktopIpc(ipcMain, { ...handlers, copy: () => "copied" }, currentFrame);
// @ts-expect-error A resolved shell error string must not be returned as success.
registerDesktopIpc(ipcMain, { ...handlers, openArtifact: async () => "" }, currentFrame);
// @ts-expect-error The request session always returns a promise, even for local commands.
registerDesktopIpc(ipcMain, { ...handlers, request: () => "unhandled" }, currentFrame);
