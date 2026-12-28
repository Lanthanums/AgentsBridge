import type { DesktopCalls } from "../../src/desktop/desktop-transport.mjs";
import type { RpcRequests, createBridgeRpc } from "../../src/bridge/bridge-rpc.mjs";

// Verify the actual payloads accepted by the transport, including the
// session's own calls. An intersection of names would hide a missing method.
declare const note: DesktopCalls;
const accepted: Pick<RpcRequests, keyof DesktopCalls> = note;
accepted.send.body.toUpperCase();

declare const services: Parameters<typeof createBridgeRpc>[0];
declare const query: RpcRequests["modelOptions"];
const catalog = await services.modelCatalog.query(query, {});
catalog.models[0]?.label.toUpperCase();
// @ts-expect-error The RPC route cannot append events behind the engine.
services.journal.append("test", null, {});
// @ts-expect-error Only the daemon can start shutting down the engine.
services.engine.prepareShutdown(true);
// @ts-expect-error A scoped reader cannot mint new access tokens.
services.access.issue({ id: "r" }, { to: "kimi", epoch: 0, hop: 0 });
// @ts-expect-error Public queries cannot supply executable overrides.
services.modelCatalog.query({ ...query, specs: {} }, {});
// @ts-expect-error A catalog request from the desktop cannot force a profile.
services.modelCatalog.query({ ...query, cursorConfig: "elsewhere" }, {});
// @ts-expect-error Worker history may only be read using a task id.
const task: RpcRequests["taskEvents"] = { collab_id: "r" };
void task.task_id;
const legacy: RpcRequests["taskEvents"] = { task_id: 0 };
services.engine.resolveTask(legacy.task_id).collabId.toUpperCase();
// @ts-expect-error A historical task payload alone does not establish ownership.
services.engine.resolveTask(legacy.task_id).task.collab_id.toUpperCase();
// @ts-expect-error A boolean cannot identify an awaited task.
const badWait: RpcRequests["wait"] = { task_id: false };
void badWait;
// @ts-expect-error Decision reports require text.
const decision: RpcRequests["decision"] = { collab_id: "r", text: [] };
decision.text.toUpperCase();

type Route = import("../../src/bridge/bridge-rpc.mjs").Operation<RpcRequests["decision"]>;
const run: Route["run"] = (report) => report.text.length;
const reportRoute: Route = { access: "nonReview", requiresOpen: true, run };
reportRoute.access.toUpperCase();
// @ts-expect-error A method cannot inherit scoped access by omission.
const noAccess: Route = { requiresOpen: true, run };
// @ts-expect-error Routes must decide whether shutdown blocks them.
const noLifetime: Route = { access: "owner", run };
// @ts-expect-error A live worker operation cannot be available during shutdown.
const inconsistent: Route = { access: "live", requiresOpen: false, run };
void [noAccess, noLifetime, inconsistent];

// Tool declarations and injected identities must map to real RPC parameters.
// This type-only comparison never starts the stdio server.
type Tool = import("../../src/bridge/mcp.mjs").AdvertisedTool;
type McpIdentity = Parameters<Extract<Tool, { name: "mesh_send" }>["prepare"]>[1];
declare const identity: McpIdentity;
// @ts-expect-error Tool handlers cannot inspect endpoint credentials.
identity.token;
// @ts-expect-error The stdio identity cannot be reassigned by a tool.
identity.actor = "dsh";
type PublicFields = {
  [T in Tool as T["name"]]: keyof T["inputSchema"]["properties"] |
    (T extends { actorField: infer Actor } ? Actor : never)
};
type ServerFields = { [T in Tool as T["name"]]: keyof RpcRequests[T["method"]] };
declare const advertised: PublicFields;
export const recognized: ServerFields = advertised;
type DispatchField = PublicFields["mesh_send"];
type ProgressField = PublicFields["mesh_progress"];
// @ts-expect-error The local retry mechanism is not a public dispatch option.
const retry: DispatchField = "retry_of";
// @ts-expect-error Progress can identify an agent but cannot grant review authority.
const reviewer: ProgressField = "reviewer";
void [retry, reviewer];

// History and standalone directory replies must be assignable to the note,
// including a stopped round whose cleanup could not be persisted.
type Pages = import("../../src/projection").PageResults;
type History = Pages["history"];
type Index = Pages["collaborations"];
declare const reply: History;
declare const snapshot: import("../../src/desktop/renderer-api").DesktopSnapshot;
const bootstrap: typeof snapshot = {
  ...reply, type: "bootstrap", events: reply.history.events,
  connected: false, replay: false,
};
bootstrap.collaborations?.directory_read?.sequence.toFixed();
bootstrap.history?.oldest?.toFixed();
const latest: History["history"] = { events: [], before: null, has_older: false };
latest.newest?.toFixed();
const directory: Index = {
  cursor: 4, offset: 0, has_more: false,
  directory_read: { instance: "bridge", sequence: 2 },
  items: [{
    id: "fixture", state: "stopped", epoch: 2,
    processes: { verified: false, failures: ["job"], persistence_error: "read only" },
  }],
};
directory.items[0]?.processes?.failures?.[0]?.toUpperCase();
// @ts-expect-error Older outcomes may not name the affected workers.
directory.items[0]?.processes?.failures.join();
const rawHistory: History["history"] = services.journal.history({ collab_id: "fixture" });
const rawDirectory: Index = services.engine.collaborations({ limit: 10 });
const rawCommands: Pages["taskEvents"] = services.journal.commandHistory({ task_id: "task", collab_id: "fixture" });
const commandBoundary: number | null = rawCommands.before;
void [rawHistory, rawDirectory, commandBoundary];
// @ts-expect-error A live command page includes the before and older boundary.
const missingBounds: Pages["taskEvents"] = { events: [] };
void missingBounds;
// @ts-expect-error A server history reply cannot omit its message page.
const incomplete: History = { cursor: 1, collaboration: null, collaborations: directory };
// @ts-expect-error A daemon read sequence requires its instance.
const unordered: Index = { ...directory, directory_read: { sequence: 1 } };
// @ts-expect-error A cursor cannot be a timestamp string.
const wrongCursor: Index = { ...directory, cursor: "10" };
void [incomplete, unordered, wrongCursor];

// The server's actual handler replies must fit every value consumed by the note.
// Dynamic wire values remain unknown until the receiving boundary validates them.
type Replies = import("../../src/bridge/bridge-rpc.mjs").RpcResults;
type DesktopResults = import("../../src/desktop/renderer-api").DesktopResults;
type DesktopRpc = import("../../src/desktop/desktop-transport.mjs").DesktopRpc;
type Consumed = Pick<DesktopResults, keyof DesktopResults & DesktopRpc>;
type Untyped = {
  [M in keyof RpcRequests]: unknown extends Replies[M] ? M : [Replies[M]] extends [never] ? M : never
}[keyof RpcRequests];
type Never<T extends never> = T;
export type ConcreteReplies = Never<Untyped>;
// Only creation has a validated control reply. Any new one needs its own check.
type Forwarded = import("../../src/desktop/request-contract.mjs").ForwardMethod;
export type UncheckedControls = Never<Exclude<keyof DesktopResults & Forwarded, "create">>;
export type KnownReplies = Never<Exclude<keyof Replies, keyof RpcRequests>>;
declare const replies: Replies;
const consumed: Consumed = replies;
consumed.create.id.toUpperCase();
consumed.taskEvents.before?.toFixed();
const pages: Pages = replies;
pages.collaborations.items[0]?.id.toUpperCase();
replies.ping.build_id.toUpperCase();
replies.scopeForProcess?.token.toUpperCase();
replies.modelOptions.models[0]?.label.toUpperCase();
replies.readRef.toUpperCase();
if (!("duplicate" in replies.send)) replies.send.task_id.toUpperCase();
services.engine.resolveTask(replies.send.task_id);
const progress: RpcRequests["progress"] = { collab_id: "r", task_id: 0, text: "" };
void progress;
// @ts-expect-error Progress cannot be reported on a boolean recording.
const invalidProgress: RpcRequests["progress"] = { collab_id: "r", task_id: false, text: "" };
void invalidProgress;
const delivered: "artifact.delivered" = replies.artifact.type;
void delivered;
// @ts-expect-error Event lookup does not prove that an attachment still exists.
replies.artifact.data.path.toUpperCase();
// @ts-expect-error Creation returns a collaboration, not the queued task.
replies.create.task_id;
// @ts-expect-error A null process binding is a valid response for an unmanaged host.
replies.scopeForProcess.token;
// @ts-expect-error Only replay can return a missing reference as null.
const missingText: Replies["readRef"] = null;
// @ts-expect-error Window display state is not part of the model catalog.
replies.modelOptions.floating;
void missingText;
