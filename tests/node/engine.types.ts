import { Engine } from "../../src/bridge/engine.mjs";
import type { Journal } from "../../src/bridge/journal.mjs";
import type { DirectoryPage, ProjectedCollaboration } from "../../src/projection";

declare const journal: Journal;
const engine = new Engine(journal);
// @ts-expect-error The periodic clock belongs to the engine.
clearInterval(engine.timer);
const round: ProjectedCollaboration = engine.get("r");
const directory: DirectoryPage = engine.collaborations({ limit: 5 });
engine.record(round, "fixture", { rows: directory.items });
for (const item of engine.snapshot().collaborations) {
  // @ts-expect-error A cold directory entry cannot satisfy a detail request.
  const detail: ProjectedCollaboration = item;
  detail.tasks;
  if ("tasks" in item) {
    const resident: ProjectedCollaboration = item;
    resident.tasks["previous"]?.state.toUpperCase();
  } else {
    item.updated_seq?.toFixed();
    // @ts-expect-error Missing detail must not be interpreted as an empty task map.
    Object.keys(item.tasks);
  }
}
engine.on("event", (e) => e.seq.toFixed());
engine.on("collaborationTerminal", (id) => id.toUpperCase());
engine.check("task").id.toUpperCase();
// @ts-expect-error A historical task may be missing its recipient.
engine.check("task").to.toUpperCase();
// @ts-expect-error A new dispatch still requires a recipient.
engine.send({ collab_id: round.id, body: "Check this" });
engine.check(1).id.toFixed();
(await engine.wait(0)).id.valueOf();
const recordedKey = engine.record(round, "fixture", {}, { task_id: false }).task_id;
// @ts-expect-error An arbitrary recorded key cannot be used as a live request.
engine.wait(recordedKey);
// @ts-expect-error Only the daemon owns the journal connection.
engine.log = journal;
// @ts-expect-error Project history alone does not prove a workspace was recorded.
engine.get("r").cwd.toUpperCase();
// @ts-expect-error A scoped publication requires an epoch.
engine.record({ id: "r" }, "fixture", {});
// @ts-expect-error Boolean legacy keys cannot authorize a task query.
engine.check(false);
// @ts-expect-error A list cannot identify a single awaited task.
engine.wait([1]);
// @ts-expect-error A directory page cannot query events by task.
engine.collaborations({ task_id: "1" });
// @ts-expect-error A terminal listener only gets the collaboration identifier.
engine.on("collaborationTerminal", (e) => e.goal);

const tuned = new Engine(journal, {
  hardMs: { kimi: 10000 }, quietMs: 100,
  workers: ({ cwd }) => cwd ? ["kimi"] : [],
  issueWorkerEndpoint: (c, task) => ({ url: c.cwd, token: task.id }),
});
tuned.hardMs.kimi?.toFixed();
// @ts-expect-error Engine configuration is fixed when the engine is created.
tuned.hardMs.kimi = 1;
// @ts-expect-error Startup limits cannot be replaced on a live engine.
tuned.hardMs = {};
// @ts-expect-error The launch hook is a constructor dependency.
tuned.ui = () => {};
// @ts-expect-error Live silence detection uses the startup interval.
tuned.quietMs = 1;
// @ts-expect-error A quiet interval must be a number.
new Engine(journal, { quietMs: "100" });
// @ts-expect-error Retired workers cannot be given runtime deadlines.
new Engine(journal, { hardMs: { gemini: 1000 } });
// @ts-expect-error A worker endpoint needs both address and private grant.
new Engine(journal, { issueWorkerEndpoint: () => ({ url: "local" }) });
// @ts-expect-error A new dispatch needs an explicit body.
engine.send({ collab_id: round.id, to: "kimi" });

const request = { collab_id: round.id, epoch: round.epoch };
engine.retryTask({ ...request, task_id: 0 });
engine.retryTask({ ...request, task_id: "0" });
// @ts-expect-error A boolean recording key does not authorize a retry.
engine.retryTask({ ...request, task_id: false });
const receipt = engine.send({ ...request, to: "kimi", body: "Check this", write_scope: [] });
if ("duplicate" in receipt) {
  // @ts-expect-error A historical duplicate can carry a numeric task ID.
  receipt.task_id.toUpperCase();
} else receipt.task_id.toUpperCase();
engine.deliver({ ...request, task_id: 0, path: "report.md" });
engine.reportCompletion({ ...request, task_id: 0 });
// @ts-expect-error A boolean recording cannot own an artifact.
engine.deliver({ ...request, task_id: false, path: "report.md" });
// @ts-expect-error A boolean recording cannot submit a task report.
engine.reportCompletion({ ...request, task_id: false });
const delivery = await engine.deliver({ ...request, task_id: receipt.task_id, path: "report.md" });
const report = await engine.reportCompletion({ ...request, task_id: receipt.task_id, artifacts: [delivery] });
const reported: true = report.reported;
const submitted = await engine.complete({ ...request, artifacts: [delivery] });
// @ts-expect-error Only the engine can settle a reviewer's completed turn.
void engine.settleReviewer;
const decision = await engine.review({ ...request, review_id: submitted.review_id, accept: reported });
decision.settling?.valueOf();
const stop = await engine.stop(round.id, "user", round.epoch);
stop.epoch.toFixed();
engine.check(receipt.task_id).result_ref?.sha256?.toLowerCase();
// @ts-expect-error Every delivered version needs a hash.
engine.complete({ ...request, artifacts: [{ path: delivery.path }] });
// @ts-expect-error Task reports are bound to one admitted task.
engine.reportCompletion({ ...request, summary: "done" });
// @ts-expect-error A file review is identified by the delivery event.
engine.reviewArtifact({ ...request, path: delivery.path });
// @ts-expect-error A review command needs a boolean vote even for sparse history.
engine.review({ ...request, review_id: submitted.review_id });
// @ts-expect-error Only the bridge chooses which verified artifact ids to approve.
engine.review({ ...request, accept: true, artifact_ids: [] });
// @ts-expect-error A live pending vote is immutable.
round.pending_decision!.accept = false;
// @ts-expect-error Stop epochs must be numbers.
engine.stop(round.id, "user", "stale");
