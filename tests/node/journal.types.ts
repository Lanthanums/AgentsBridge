import type { AppendOptions, EventOwner } from "../../src/bridge/event-envelope.mjs";
import type { Journal } from "../../src/bridge/journal.mjs";
import type { CommandPage, DirectoryPage } from "../../src/projection";

declare const journal: Journal;
journal satisfies Disposable;
journal.writeJson("fixture.json", {}, { mode: 0o600 });
// @ts-expect-error Snapshot writers can request a mode but cannot intercept the atomic replacement.
journal.writeJson("fixture.json", {}, { mode: 0o600, beforeReplace() {} });
const owner = { id: "c", epoch: 0 } satisfies EventOwner;
const commands: CommandPage = journal.commandHistory({ task_id: "task", collab_id: owner.id });
const directory: DirectoryPage = journal.collaborations({ limit: 5 });
journal.history({ collab_id: directory.items[0]?.id, before: commands.oldest });
const publication: AppendOptions = {
  onCommit(event, snapshot) {
    event.seq.toFixed();
    snapshot().seq.toFixed();
    // @ts-expect-error A listener only receives committed records, never an untyped payload.
    snapshot().type.toFixed();
  },
};
journal.append("fixture", owner, { active: true }, publication);
journal.append("fixture", { id: null, project_id: "p" }, {}, publication);
journal.on("event", (event) => event.type.toLowerCase());
for (const event of journal.scan({ types: ["fixture"] })) event.seq.toFixed();
journal.commandHistory({ task_id: 0, collab_id: owner.id });
// @ts-expect-error A recorded boolean does not name a queryable task.
journal.commandHistory({ task_id: true });
journal.scan({ task_id: 0, types: ["task.completed"] });
// @ts-expect-error A boolean recording key is not a queryable task identifier.
journal.scan({ task_id: false });
// @ts-expect-error A journal owns the sequence used for its next write.
journal.lastSeq = 0;
// @ts-expect-error An arbitrary descriptor cannot replace the active file.
journal.fd = -1;
// @ts-expect-error A new event scoped to a collaboration needs its current epoch.
journal.append("fixture", { id: "c" });
// @ts-expect-error An exact command history query must name a task.
journal.commandHistory({ collab_id: "c" });
// @ts-expect-error A scan controls its own forward cursor.
journal.scan({ after: 42 });
// @ts-expect-error A boolean does not provide the task index needed for filtering.
journal.history({ visibleTasks: true });
// @ts-expect-error Replayed task identities can be absent.
journal.find("id")?.task_id.valueOf();
// @ts-expect-error An existing recording key need not be text.
journal.find("id")?.task_id?.trim();
// @ts-expect-error Inherited command data must carry the source sequence.
const unversioned: CommandPage = { events: [], inherited_fields_by_event: { e: { summary: { value: "?" } } } };
void unversioned;
