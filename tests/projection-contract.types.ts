import { collaborationFromStart, projectCollaborationEvent } from "../src/bridge/collaboration-events.mjs";
import { usageFromSnapshot, projectUsage, resolveReportedUsage } from "../src/bridge/usage-events.mjs";
import { projectTask, taskById, taskEvents, taskInFlight, storeTask } from "../src/bridge/task-events.mjs";
import { artifactAcceptance, isContentIdentity, latestArtifacts } from "../src/bridge/artifact-events.mjs";
import { captureCompletion, completionStatus, filesDelivered, handoffGenerated, isProcessCleanup, processesTerminated, projectTerminalOutcome } from "../src/bridge/completion.mjs";
import { participantPresentation } from "../src/ui/avatar-state.ts";
import { insideMenuTriangle } from "../src/ui/menu-aim.ts";
import { createEvent, type JournalEvent } from "../src/bridge/event-envelope.mjs";
import { collectCommands, captureCommandRead, type CommandNavigation } from "../src/ui/command-pages.ts";
import { emptyModel, hydrateSnapshot, mergeIndex, project } from "../src/ui/model.ts";
import { messageGraph } from "../src/ui/presentation.ts";
import { roundScope } from "../src/ui/note-model.ts";
import { draftTarget, isRetryTarget, type Draft } from "../src/ui/task-dispatch.ts";
import type { useCollaborationFeed } from "../src/ui/use-collaboration-feed";

declare const feed: ReturnType<typeof useCollaborationFeed>;
declare const details: ReturnType<typeof useCollaborationFeed>["detailContent"];
// @ts-expect-error A directory may omit the requested collaboration.
feed.model.collaborations.example.id;
const listed = feed.model.collaborations.example;
if (listed) {
  // @ts-expect-error An existing directory row may have no task detail.
  listed.tasks;
  // @ts-expect-error An unconfirmed listing cannot authorize an artifact operation.
  listed.artifacts;
  // @ts-expect-error Navigation data cannot bind a control request.
  roundScope(listed);
  // @ts-expect-error A draft must capture a loaded collaboration.
  draftTarget(listed);
}
// @ts-expect-error A page may contain no visible messages.
feed.model.messages[0].id;

// @ts-expect-error Published message pages are shared until the next visible message.
feed.model.messages.pop();
// @ts-expect-error Appending a collaboration belongs to the projection.
feed.model.order.push("extra");
// @ts-expect-error Published command rows must be replaced through projection.
delete feed.model.commands.example;
// @ts-expect-error Readers cannot replace a published page behind the feed.
feed.model.messages = [];
// @ts-expect-error Shared indexes change only when the projection replaces the model.
feed.model.commands = {};
// @ts-expect-error A collaboration list belongs to the model that emitted it.
feed.model.order = [];
// @ts-expect-error Local receipt times are published for lookup only.
feed.model.arrivals.clear();
// @ts-expect-error The feed owns the published clock, including replacement.
feed.model.arrivals = new Map();
declare const page: CommandNavigation;
// @ts-expect-error Navigation publishes a read-only command index.
delete page.commands.example;
// @ts-expect-error Refreshing command history must produce a new page.
page.commands = {};

// Require populated rows below, so unrelated missing-index errors cannot make
// field-level negative checks succeed.
const round = feed.collaboration;
if (!round) throw new Error("fixture needs a selected collaboration");
// @ts-expect-error Loading all task data does not grant a missing epoch.
round.epoch.toFixed();
hydrateSnapshot({ collaboration: { ...round, state: "stopped", epoch: null } });
// @ts-expect-error Null epoch compatibility applies only to a recorded stop.
hydrateSnapshot({ collaboration: { ...round, state: "active", epoch: null } });
mergeIndex(feed.model, { items: [{ id: "old", state: "stopped", epoch: null }] });
// @ts-expect-error A directory cannot return a null active epoch.
mergeIndex(feed.model, { items: [{ id: "old", state: "active", epoch: null }] });
const existingScope = roundScope(round);
window.bridge.request("stop", existingScope);
window.bridge.request("retryTask", { ...existingScope, task_id: "task" });
// @ts-expect-error A captured historical scope cannot replace a verified first dispatch.
const first: NonNullable<Draft["firstDispatch"]> = { ...existingScope, id: "send", to: "dsh", body: "start" };
void first;
const report = resolveReportedUsage({ tokens: null }, { tokens: 0 });
const usage = usageFromSnapshot({ tokens: 0, unknown: true });
round.usage = projectUsage(usage, { type: "usage.recorded", data: report });
// @ts-expect-error A nullable per-attempt report is not a cumulative usage total.
round.usage = report;
// @ts-expect-error A new event must produce a new total rather than mutate an older snapshot.
round.usage.tokens++;
const graph = messageGraph(round.participants, feed.model.messages);
const accepted = artifactAcceptance(round);
accepted(42);
accepted(false);
// @ts-expect-error A compound journal value cannot identify an approved delivery.
accepted(["file"]);
// @ts-expect-error A stored approval may have a legacy, non-string identity.
const liveApproval: string[] | undefined = round.accepted_artifact_ids;
void liveApproval;
hydrateSnapshot({ collaboration: {
  ...round,
  artifacts: [{ path: "old" }, { path: "numeric", event_id: 17 }, { path: "flag", event_id: false, sha256: null }],
  handoff: { summary: "partial" },
} });
// @ts-expect-error An artifact still needs a path even if its original digest is absent.
hydrateSnapshot({ collaboration: { ...round, artifacts: [{ event_id: 17 }] } });
const file = latestArtifacts(round.artifacts)[0];
const node = graph.nodes[0];
const message = feed.model.messages[0];
const command = feed.commandHistory.commands[0];
declare const initial: ReturnType<typeof emptyModel>["commands"][string];
if (!file || !node || !message || !command) throw new Error("fixture needs populated rows");
// @ts-expect-error A recorded identifier cannot be passed directly to the live desktop.
window.bridge.openArtifact(file.event_id, false);
// @ts-expect-error The recorded ID alone cannot authorize a live artifact review.
window.bridge.request("reviewArtifact", { ...existingScope, artifact_id: file.event_id });
// @ts-expect-error An existing delivery retains its identity through review.
file.event_id = "replacement";
// @ts-expect-error Updating an existing message would corrupt other views of this page.
message.body = "changed";
if (message.full_ref) {
  // @ts-expect-error A reference binds the original content to the message.
  message.full_ref.path = "different";
}
// @ts-expect-error Even indexed command records can be shared by multiple pages.
initial.finished = true;
// @ts-expect-error A provider command is not guaranteed to be directly renderable text.
command.command satisfies string | undefined;
// @ts-expect-error An agent action can carry the same structured tool payload.
node.action satisfies string | undefined;
// @ts-expect-error Older command summaries can contain provider data.
command.summary satisfies string | undefined;
// @ts-expect-error A command card must not mutate a cached result.
command.summary = "changed";
if (command.output_ref) {
  // @ts-expect-error Shared file references cannot be retargeted by a reader.
  command.output_ref.sha256 = "different";
}
// @ts-expect-error The historical envelope can lack the delivering agent.
file.source_agent.toUpperCase();
// @ts-expect-error An individual artifact review must bind an exact event ID.
round.artifact_reviews = { one: { sha256: "digest" } };
// @ts-expect-error A historical collection may contain unversioned files.
filesDelivered([], round.artifacts);
// @ts-expect-error History may omit the digest needed for completion.
captureCompletion("finished", [file]);
if (!isContentIdentity(file)) throw new Error("fixture needs a versioned file");
const submission = captureCompletion("finished", [file]);
filesDelivered(submission.artifacts, [file]);
// @ts-expect-error The captured list cannot grow while a delivery is in flight.
submission.artifacts.push(file);
// @ts-expect-error An incomplete file reference cannot identify a version.
captureCompletion("finished", [{ path: file.path }]);
// @ts-expect-error The completion summary must contain text if supplied.
captureCompletion(0, [file]);
declare const cleanup: unknown;
if (isProcessCleanup(cleanup)) {
  cleanup.verified.valueOf();
  cleanup.failures?.[0]?.toUpperCase();
  // @ts-expect-error A cleanup may lack diagnostics.
  cleanup.persistence_error.trim();
}
// @ts-expect-error A local cleanup result always records a full list.
projectTerminalOutcome(round, { type: processesTerminated, epoch: round.epoch, data: { verified: true } });
hydrateSnapshot({ collaboration: { ...round, tasks: {
  sparse: { state: "completed" },
  old: { to: "dsh", retry_of: false },
  empty: { state: null, error: null, collab_id: null },
} } });
const retry = completionStatus(round.tasks).failed[0];
if (!retry) throw new Error("fixture needs a failed task");
// @ts-expect-error Legacy rows can lack an ID even when stored under a name.
retry.id.toString();
// @ts-expect-error An unknown or absent state still blocks review.
retry.state.toUpperCase();
if (isRetryTarget(retry))
  window.bridge.request("retryTask", { ...existingScope, task_id: retry.id });
projectTerminalOutcome(round, {
  type: processesTerminated, epoch: round.epoch,
  data: { verified: true, failures: [], persistence_error: "write failed" },
});
// @ts-expect-error A handoff requires a journal identity and timestamp even after a local cleanup.
projectTerminalOutcome(round, { type: handoffGenerated, epoch: round.epoch, data: { path: "handoff" } });
// @ts-expect-error Cleanup outcomes without a journal event must still bind to a specific epoch.
projectTerminalOutcome(round, { type: processesTerminated, data: { verified: false, failures: ["busy"] } });
projectTask(retry, { type: taskEvents.cancelled, time: "now", epoch: 2, data: { reason: "stop" } });
// @ts-expect-error Only local cancellation can be projected without a durable journal identity.
projectTask(retry, { type: taskEvents.completed, time: "now", epoch: 2, data: { reason: "stop" } });
const stored = taskById(round.tasks, null);
taskInFlight(stored);
// @ts-expect-error A missing task cannot be used as a confirmed retry target.
stored.to;
// @ts-expect-error An artifact is not a task update.
storeTask(round.tasks, "task", file);
// @ts-expect-error Old tasks may lack their original message.
retry.body.trim();
details.select({ kind: "message", value: message });
details.select({ kind: "artifact", value: file });
details.select({ kind: "agent", value: node });

// @ts-expect-error A delivery cannot stand in for a conversation message.
details.select({ kind: "message", value: file });
// @ts-expect-error Graph nodes do not own message bodies.
node.body;
// @ts-expect-error A task ID cannot substitute for a delivery event ID.
retry.event_id;
// @ts-expect-error Only the subscription can append events to pending command reads.
feed.commandHistory.capturePending([]);
// @ts-expect-error Command output references are not message references.
command.full_ref;
// @ts-expect-error The initial projection must expose the same rows as subsequent views.
initial.full_ref;

hydrateSnapshot({ collaboration: { ...round, participants: { removed: null } } });
const slot = round.participants.archived;
if (slot !== undefined) {
  // @ts-expect-error An own slot can be empty in older history.
  slot.agent;
}

// A projected participant can already carry external metadata in old recordings.
round.participants.legacy = { agent: "legacy", state: "waiting", external: true, progress: "activity" };
details.select({ kind: "agent", value: { agent: "bridge", external: true } });
// @ts-expect-error A synthetic node is not a joined participant.
round.participants.synthetic = { agent: "bridge", external: true };

// @ts-expect-error A single task cannot replace an agent's completion counts.
participantPresentation(node, round, retry, 0, 60);
// @ts-expect-error Pointer coordinates need both axes.
insideMenuTriangle({ x: 0 }, { x: 1, y: 2 }, new DOMRect());

const envelope = { seq: 1, id: "event", type: "fixture" };
const event = createEvent({ ...envelope, collab_id: "round", epoch: 1 }) satisfies JournalEvent;
// @ts-expect-error The current writer never emits an older schema version.
event.schema_version = 1;
createEvent({ ...envelope, collab_id: null });
// @ts-expect-error New collaboration events always identify their epoch.
createEvent({ ...envelope, collab_id: "round" });
// @ts-expect-error Payloads written to the current journal must be objects.
createEvent({ ...envelope, data: "not an object" });
const legacy: JournalEvent = { ...envelope, time: "legacy", collab_id: "round" };
const candidate = collaborationFromStart({ ...legacy, schema_version: 1 });
// @ts-expect-error A non-start event cannot supply a new collaboration.
projectCollaborationEvent(candidate, event);
if (candidate) {
  projectCollaborationEvent(candidate, event);
  // @ts-expect-error A live queue entry must retain its own task ID.
  storeTask(candidate.tasks, "example", { state: "running" });
  // @ts-expect-error The current queue never creates a task without a state.
  storeTask(candidate.tasks, "example", { id: "example" });
  // @ts-expect-error Old start events can lack a title.
  candidate.title.toUpperCase();
}
const loaded = hydrateSnapshot({ collaboration: { ...round, usage: { tokens: 0, unknown: true } } });
const replayed = project(loaded, [event, legacy], 0);
mergeIndex(replayed, { items: [{ id: "older", epoch: 1, state: "active" }] }, null);
// @ts-expect-error A directory summary cannot stand in for a full historical projection.
hydrateSnapshot({ collaboration: { id: "older", epoch: 1, state: "active" } });
mergeIndex(replayed, { items: [{ id: "legacy" }] }, null);
// @ts-expect-error A directory entry requires a collaboration ID, even in old histories.
mergeIndex(replayed, { items: [retry] }, null);
// @ts-expect-error Timestamps on the subscription are numeric receipt times.
project(loaded, [event], event.time);
collectCommands(emptyModel().commands).record(legacy);
// @ts-expect-error An arbitrary event payload cannot be assumed to contain a message.
legacy.data.body;
// @ts-expect-error Rendered rows cannot replace indexed command storage.
collectCommands(feed.commandHistory.commands);
// @ts-expect-error A read must identify the collaboration that receives its updates.
captureCommandRead({ token: "read", task: "task", updates: {}, overflowed: false }, []);
