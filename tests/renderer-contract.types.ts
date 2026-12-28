import { parseCursorModels, resolveCursorExecution } from "../src/bridge/cursor-models.mjs";
import { normalizeExecution } from "../src/bridge/agents.mjs";
import type { useViewMotion } from "../src/ui/motion.ts";
import { prepareFeedUpdate } from "../src/ui/collaboration-feed.ts";
import type { DesktopParams, ModelCatalog, WindowUpdate } from "../src/desktop/renderer-api";
import type { desktopEventUpdates } from "../src/desktop/event-updates.mjs";
import { desktopIpcChannels } from "../src/desktop/ipc-contract.mjs";
import { desktopRequests } from "../src/desktop/request-contract.mjs";

// @ts-expect-error The marker for loaded history belongs to the reader.
export type { loadedRound } from "../src/desktop/renderer-api";
// @ts-expect-error Delivery is an internal detail of the projection.
export type { Delivery } from "../src/projection";
// @ts-expect-error Query results expose efforts through the catalog shape.
export type { Effort } from "../src/model-catalog";

declare function animateView(...args: Parameters<typeof useViewMotion>): void;
animateView("ball", false, 2);
// @ts-expect-error The native mode name cannot select a renderer surface.
animateView("docked", false, 2);
// @ts-expect-error A preview flag must never stand in for the presentation revision.
animateView("floater", false, true);

const bridge = window.bridge;
bridge.snapshot().then(({ collaboration }) => {
  if (!collaboration) return;
  // @ts-expect-error Older selections may predate lifecycle state.
  collaboration.state.toUpperCase();
  // @ts-expect-error An old detail may lack an epoch, including a legacy null stop.
  collaboration.epoch.toFixed();
});
bridge.request(desktopRequests.create, {
  goal: "new", cwd: "workspace", title: "new", participants: [], coordinator: "dsh", execution: {},
}).then((created) => created.epoch.toFixed());
// @ts-expect-error An unbound request cannot manufacture an unversioned scope.
bridge.request(desktopRequests.stop, { collab_id: "legacy", epoch: undefined });
// @ts-expect-error A historical null is not a control epoch.
bridge.request(desktopRequests.send, { collab_id: "old", epoch: null, id: "id", to: "dsh", body: "work" });
const scope = { collab_id: "fixture", epoch: 2 };
declare const target: "send" | "stop";
declare const actions: import("../src/ui/use-desktop-actions").DesktopActions;
// @ts-expect-error A stop payload cannot be used while send is still possible.
bridge.request(target, scope);
// @ts-expect-error The action wrapper keeps the same method and payload relationship.
actions.request(target, scope);
// @ts-expect-error The review decision is not a stop option.
bridge.request(desktopRequests.stop, { ...scope, accept: true });
// @ts-expect-error A draft action cannot force a refresh of the model catalog.
actions.request(desktopRequests.modelOptions, { to: "dsh", read_id: "read", refresh: true });
const changed: Promise<{ ok: true } | undefined> = actions.request(desktopRequests.selected, { id: "selected" });
const pair: ["selected", { id: string }] | ["replayNext", { count: number }] =
  target === "stop" ? ["selected", { id: "test" }] : ["replayNext", { count: 1 }];
const combined: Promise<{ ok: true } | { count: number }> = bridge.request(...pair);
void [changed, combined];

const selected: Promise<{ ok: true }> = bridge.request(desktopRequests.selected, { id: scope.collab_id });
const replayed: Promise<{ count: number }> = bridge.request(desktopRequests.replayNext, {});
const cancelled: Promise<{ ok: true }> = bridge.request(desktopRequests.cancelModelOptions, { read_id: "r" });
void [selected, replayed, cancelled];
bridge.request(desktopRequests.historyIndex, { direction: "older" }).then((index) => {
  index?.items[0]?.id.toUpperCase();
  // @ts-expect-error Historical directory replies may omit a row's epoch.
  index?.items[0]?.epoch.toFixed();
});
// @ts-expect-error A live stop reply has not been decoded as a simulated replay receipt.
const stopped: Promise<{ state: "stopped" }> = bridge.request(desktopRequests.stop, scope);
// @ts-expect-error The note does not decode retry receipts.
const retried: Promise<{ task_id: string }> = bridge.request(desktopRequests.retryTask, { ...scope, task_id: "task" });
void [stopped, retried];
bridge.request(desktopRequests.retryTask, { ...scope, task_id: 0 });
bridge.request(desktopRequests.deliver, { ...scope, task_id: 0, path: "file" });
// @ts-expect-error An artifact cannot be delivered for a boolean recording.
bridge.request(desktopRequests.deliver, { ...scope, task_id: false, path: "file" });
bridge.request(desktopRequests.taskEvents, { task_id: 0, read_id: "command" });
bridge.request(desktopRequests.taskEvents, { task_id: 0, collab_id: "round", read_id: "command" });
// @ts-expect-error A task number cannot stand in for the requested collaboration.
bridge.request(desktopRequests.taskEvents, { task_id: 0, collab_id: 0, read_id: "command" });
// @ts-expect-error A command history query cannot use a boolean key.
bridge.request(desktopRequests.taskEvents, { task_id: false, read_id: "command" });
// @ts-expect-error A historic boolean task key is not a retry target.
bridge.request(desktopRequests.retryTask, { ...scope, task_id: false });
bridge.request(desktopRequests.review, { ...scope, review_id: "r", accept: true });
bridge.request(desktopRequests.reviewArtifact, { ...scope, artifact_id: "e" });
// @ts-expect-error File approval cannot substitute a task ID for an artifact ID.
bridge.request(desktopRequests.reviewArtifact, { ...scope, task_id: "task" });
// @ts-expect-error Round decisions include the review identity even for older snapshots.
bridge.request(desktopRequests.review, { ...scope, accept: true });
// @ts-expect-error Stale rounds must not be retried without an epoch.
bridge.request(desktopRequests.retryTask, { collab_id: "fixture", task_id: "task" });
// @ts-expect-error Read cancellation uses its own read identity.
bridge.request(desktopRequests.cancelTaskEvents, { task_id: "task" });
// @ts-expect-error The desktop bridge only exposes the desktop request table.
bridge.request("mesh_send", {});
// @ts-expect-error Values outside the desktop action set cannot cross the window channel.
bridge.window("quit");

type Expect<T extends true> = T;
type SameKeys<A, B> = [A, B] extends [B, A] ? true : false;
export type BridgeKeys = Expect<SameKeys<
  keyof typeof bridge, Exclude<keyof typeof desktopIpcChannels, "update"> | "subscribe"
>>;

export type RequestKeys = Expect<SameKeys<keyof DesktopParams, keyof typeof desktopRequests>>;

export type InvocationsCoverChannels = Expect<SameKeys<
  keyof import("../src/desktop/ipc-contract.mjs").InvokeArgs,
  Exclude<keyof typeof desktopIpcChannels, "window" | "update">
>>;
bridge.dockPreview();
bridge.dragEnd();
bridge.openArtifact("file", false);
bridge.window("undock");
// @ts-expect-error A string is not a preview flag.
bridge.dockPreview("false");
// @ts-expect-error An artifact requires the id of a delivery.
bridge.openArtifact(2, true);
// @ts-expect-error The renderer has to make the file or folder choice.
bridge.openArtifact("event");
// @ts-expect-error The drag end reason is text when present.
bridge.dragEnd(123);

const preview: Promise<void> = bridge.dockPreview(true);
void preview;

// @ts-expect-error The context-isolated renderer has no Node environment.
process.cwd();

// Updates delivered by preload use the event table's discriminants.
type Update = Parameters<Parameters<typeof bridge.subscribe>[0]>[0];
const checkUpdate = (update: Update) => update;
checkUpdate({ type: "connection", connected: true });
checkUpdate({ type: "command-events", collab_id: "fixture", events: [] });
// @ts-expect-error A history failure always carries its message.
checkUpdate({ type: "history-error" });
// @ts-expect-error Command batches cannot be delivered as connection changes.
checkUpdate({ type: "connection", events: [] });
// @ts-expect-error Unknown update names are not accepted.
checkUpdate({ type: "bridge-message", events: [] });

export type UpdateKeys = Expect<SameKeys<
  Update["type"], (typeof desktopEventUpdates)[keyof typeof desktopEventUpdates]
>>;

({ type: "transition", presentationRevision: 4 }) satisfies WindowUpdate;
// @ts-expect-error A connection notification cannot enter the native presentation path.
({ type: "connection", floating: true }) satisfies WindowUpdate;
// @ts-expect-error Presentation revisions count committed native transitions.
checkUpdate({ type: "drag", dragging: true, presentationRevision: "3" });
// @ts-expect-error Window flags must remain booleans.
checkUpdate({ type: "window", docked: "false" });

// Journal metadata uses null where a collaboration, task, or agent is absent.
checkUpdate({ type: "events", events: [{
  id: "fixture", seq: 1, time: "2026-11-04T07:33:28.924Z", type: "collaboration.started",
  collab_id: "fixture", agent: null, task_id: null, data: {},
}] });

checkUpdate({ type: "history-index", index: { items: [{ id: "old" }] }, index_offset: 0 });
checkUpdate({ type: "bootstrap", connected: true, replay: false, events: [], collaborations: { items: [{ id: "old" }] } });
bridge.snapshot().then(snapshot => {
  // @ts-expect-error Bootstrap listings have the same sparse lifecycle as historyIndex.
  snapshot.collaborations?.items[0]?.state.toUpperCase();
});
const page = { replay: false, browsingHistory: false };
prepareFeedUpdate({ type: "connection", connected: true }, page);
// @ts-expect-error History failures go to the error surface and cannot update the projection.
prepareFeedUpdate({ type: "history-error", error: "failed" }, page);

const selection = normalizeExecution({ model: "fixture" });
bridge.request(desktopRequests.modelOptions, { to: "cursor", model: selection.model, read_id: "r" });
// @ts-expect-error Normalized selections have no independent effort alias.
selection.effort;

// Every model offered by the parser can be both displayed and executed.
const cursorModels = parseCursorModels("fixture-high - High");
({ models: cursorModels }) satisfies ModelCatalog;
resolveCursorExecution(cursorModels, selection) satisfies string;

declare const listing: ModelCatalog;
// @ts-expect-error The same listing can be shared across multiple reads.
listing.models?.pop();
// @ts-expect-error Model selection must not overwrite a provider's advertised variant.
if (listing.models?.[0]?.variants) listing.models[0].variants.low = "other";
// @ts-expect-error A model option always has a printable label.
({ models: [{ id: "unlabeled" }] }) satisfies ModelCatalog;
