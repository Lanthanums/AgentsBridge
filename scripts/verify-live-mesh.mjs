import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { join } from "node:path";
import { projectRoot } from "../src/bridge/discover.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { isNativeSessionId, isWorkerKind } from "../src/bridge/agents.mjs";
import { messageEvents } from "../src/bridge/message-events.mjs";
import { isTaskId, taskById, taskInFlight } from "../src/bridge/task-events.mjs";
import {
  beginVerificationRun, saveProbeEvidence, verificationError, withProbeEnvironment, withProbeOutput,
} from "./verification-run.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";
import { verificationOptions } from "./verification-options.mjs";

/**
 * @typedef {Awaited<ReturnType<typeof startDaemon>>} Daemon
 * @typedef {import("../src/bridge/agents.mjs").WorkerKind} WorkerKind
 * @typedef {import("../src/projection").WorkspaceCollaboration} Round
 * @typedef {import("../src/projection").Task} Task
 * @typedef {{agent: WorkerKind, source: string, next: string, source_session?: string,
 *   next_session?: string, result: Task}} HandoffEvidence
 */

// A request can enqueue result notifications while completing. Discover them
// after each wait, and let the engine decide when a worker has been released.
/** @param {Daemon["engine"]} engine @param {Round} collaboration */
async function settle(engine, collaboration, timeout = 360000) {
  const until = performance.now() + timeout;
  /** @type {Set<Task["id"]>} */
  const finished = new Set();
  for (;;) {
    const tasks = Object.values(collaboration.tasks);
    const task = tasks.find(({ id }) => !finished.has(id));
    if (!task) return tasks;
    if (!isTaskId(task.id)) throw new Error("INVALID_LIVE_TASK");
    const remaining = Math.ceil(until - performance.now());
    if (remaining <= 0) throw new Error("LIVE_SETTLE_TIMEOUT");
    if (!taskInFlight(await engine.wait(task.id, remaining))) finished.add(task.id);
  }
}

/**
 * @param {Daemon["journal"]} journal @param {Round} collaboration
 * @param {{taskId: import("../src/projection").TaskId, from: WorkerKind, others: WorkerKind[], notifications: Task[]}} plan
 */
function inspectDirections(journal, collaboration, { taskId, from, others, notifications }) {
  /** @type {Map<WorkerKind, Task>} */
  const requests = new Map();
  const events = journal.scan({ collab_id: collaboration.id, types: [messageEvents.sent] });
  for (const { data, task_id } of events) {
    if (!isJsonObject(data)) throw new Error("Invalid live message");
    if (data.type !== "request") continue;
    const task = isTaskId(task_id) && taskById(collaboration.tasks, task_id);
    if (!task || task.message_type !== "request" || task.from !== data.from || task.to !== data.to)
      throw new Error("Request does not match its task");
    if (task.id === taskId && task.from === "user" && task.to === from) continue;
    const { to } = task;
    if (task.from !== from || !isWorkerKind(to) || !others.includes(to))
      throw new Error(`Unexpected request from ${task.from} to ${to}`);
    if (requests.has(to)) throw new Error(`Duplicate request from ${from} to ${to}`);
    requests.set(to, task);
  }
  return others.map((to) => {
    const task = requests.get(to);
    return {
      from, to,
      observed: task !== undefined,
      acknowledged: task?.summary?.trim() === `ACK_TO_${from.toUpperCase()}`,
      notified: task !== undefined && notifications.some((wake) =>
        wake.reply_to === task.id && wake.from === to && wake.to === from),
    };
  });
}

// Each new collaboration starts fresh, even when a previous round skipped
// this agent. Native IDs are scoped to their provider.
/** @param {Set<string>} seen @param {Round} round @param {WorkerKind[]} agents */
function checkSessions(seen, round, agents) {
  for (const agent of agents) {
    const id = round.participants[agent]?.session_id;
    if (!isNativeSessionId(id)) throw new Error("Missing CLI session for " + agent);
    const key = agent + ":" + id;
    if (seen.has(key)) throw new Error("Expected a fresh CLI session for " + agent);
    seen.add(key);
  }
}

/** @param {Round} previous @param {Round} next @param {Task} task */
function checkHandoff(previous, next, task) {
  if (task.state !== "completed") throw new Error("Handoff task failed");
  if (next.upstream?.collab_id !== previous.id || !previous.goal ||
      !("goal" in next.upstream) || next.upstream.goal !== previous.goal)
    throw new Error("Invalid upstream handoff");
  // Accept labels and line breaks, but require a complete collaboration
  // identifier followed by the actual goal in the reply to this challenge.
  const facts = task.summary?.split(/\bHANDOFF_OK\b/, 2)[1] ?? "";
  const goalAt = facts.indexOf(previous.goal);
  if (goalAt < 0 || !facts.slice(0, goalAt).split(/[^\w-]+/).includes(previous.id))
    throw new Error("Missing upstream handoff evidence");
}

/** @param {import("./verification-run.mjs").VerificationWriter} writer @param {import("./verification-options.mjs").Selection<WorkerKind>} options */
async function verifyLiveMesh(writer, { selected: kinds, focus }) {
  /** @type {{at: string, handoff?: HandoffEvidence}} */
  const details = { at: new Date().toISOString() };
  const { report, assertCurrent } = beginVerificationRun(writer, details);
  const { home } = report;
  let d;
  try {
    // Every participant needs a distinct peer. Focus narrows edges but
    // always leaves the focus itself as a recipient for the other senders.
    if (kinds.length < 2) throw new Error("Live mesh verification requires at least two agents");
    d = await startDaemon({ home });
    /** @type {Set<string>} */
    const sessions = new Set();
    let previous;
    for (const from of kinds) {
      const others = kinds.filter(
        (k) => k !== from && (!focus || from === focus || k === focus),
      );
      assertCurrent();
      const c = await d.engine.create({
        cwd: home,
        goal: `Validate real mesh delivery from ${from} to ${others.join(",")} without file writes`,
        participants: [from],
        budget: { max_rounds: 16 },
      });
      const fallback =
        from === "cursor"
          ? `For each target run this command with the shell tool (no MCP needed): node "${join(projectRoot, "scripts/scoped-send.mjs")}" TARGET "No delegation or tools. Reply exactly ACK_TO_CURSOR". Replace TARGET with each listed agent. Inherited capability credentials are handled by the script; do not print environment variables.`
          : `For EACH listed agent call the agentsbridge mesh_send tool exactly once, body="No delegation or tools. Reply exactly ACK_TO_${from.toUpperCase()}".`;
      assertCurrent();
      const task = d.engine.send({
        collab_id: c.id,
        to: from,
        body: `Bounded integration test. Targets: ${others.join(", ")}. ${fallback} Do not use legacy mesh tools. After sends return task ids, immediately reply SENT_${from.toUpperCase()}. Do not wait or loop. Do not call complete. When you later receive result notifications simply reply RECEIVED without further tools.`,
      });
      const tasks = await settle(d.engine, c);
      assertCurrent();
      const notifications = tasks.filter((t) => t.message_type === "result");
      const directions = inspectDirections(d.journal, c, { taskId: task.task_id, from, others, notifications });
      report.checks.push({
        collab_id: c.id,
        task_id: task.task_id,
        directions,
        tasks: tasks.map((t) => ({
          id: t.id,
          to: t.to,
          state: t.state,
          error: t.error,
          summary: t.summary,
        })),
        result_wakeups: notifications.length,
      });
      if (!tasks.length || tasks.some((t) => t.state !== "completed"))
        throw new Error(`Live tasks failed in ${c.id}`);
      if (directions.some((x) => !x.observed))
        throw new Error(`Missing real MCP directions from ${from}`);
      if (directions.some((x) => !x.acknowledged || !x.notified))
        throw new Error(`Missing acknowledgement or notification for ${from}`);
      if (notifications.length !== directions.length || tasks.length !== 1 + 2 * directions.length)
        throw new Error("Unexpected task or result notification count for " + from);
      checkSessions(sessions, c, [from, ...others]);
      await d.engine.complete({
        collab_id: c.id,
        summary: "Delivery assertions checked by integration runner",
      });
      assertCurrent();
      await d.engine.review({ collab_id: c.id, accept: true });
      previous = c;
      console.log(JSON.stringify(report.checks.at(-1)));
    }
    // A focused round may never have contacted the first agent in the list.
    if (!previous) throw new Error("No live collaboration to hand off");
    const recipient = previous.participants[kinds[0]] ? kinds[0] : focus;
    if (!recipient) throw new Error("No handoff recipient");
    assertCurrent();
    const next = await d.engine.create({
      cwd: home,
      goal: "Validate fresh collaboration receives prior handoff",
      upstream: previous.id,
    });
    assertCurrent();
    const task = d.engine.send({
      collab_id: next.id,
      to: recipient,
      body: "No tools or delegation. Read the upstream handoff. Reply HANDOFF_OK followed by its collab_id and goal.",
    });
    const tasks = await settle(d.engine, next);
    assertCurrent();
    report.handoff = {
      agent: recipient,
      source: previous.id,
      next: next.id,
      source_session: previous.participants[recipient]?.session_id,
      next_session: next.participants[recipient]?.session_id,
      result: d.engine.check(task.task_id),
    };
    if (tasks.length !== 1) throw new Error("Unexpected handoff tasks");
    checkHandoff(previous, next, report.handoff.result);
    checkSessions(sessions, next, [recipient]);
    await d.engine.complete({ collab_id: next.id, summary: "Handoff smoke passed" });
    assertCurrent();
    await d.engine.review({ collab_id: next.id, accept: true });
  } catch (error) {
    report.error = verificationError(error, { stack: true });
  }
  try {
    await d?.close();
  } catch (error) {
    const detail = verificationError(error, { stack: true });
    report.cleanup_errors = [detail];
    report.error ??= detail;
  }
  report.ok = report.error === undefined;
  saveProbeEvidence(() => {
    try {
      writer.publish(report, { beforeReplace: report.ok ? assertCurrent : undefined });
    } catch (error) {
      if (report.ok) writer.fail(error, () => ({ ...report, ok: false }));
      throw error;
    }
    if (!report.ok) {
      process.exitCode = 1;
      console.error(report.error);
    }
    console.log(JSON.stringify({ ok: report.ok, error: report.error, home }));
  }, report.error, ...(report.cleanup_errors ?? []));
}

if (isDirectRun(import.meta)) {
  const options = verificationOptions({
    defaults: ["dsh", "kimi", "codex"], allowFocus: true,
  });
  const root = join(projectRoot, "outputs/live-mesh");
  const reportPath = join(root, options.focus ? `${options.focus}-report.json` : "latest-report.json");
  await withProbeOutput(projectRoot, reportPath, writer => withProbeEnvironment(configure => {
    configure({ AGENTSBRIDGE_NO_UI: "1" });
    return verifyLiveMesh(writer, options);
  }));
}
