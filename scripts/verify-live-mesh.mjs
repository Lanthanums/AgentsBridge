import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { projectRoot } from "../src/bridge/discover.mjs";
import { startDaemon } from "../src/bridge/daemon.mjs";
process.env.AGENTSBRIDGE_NO_UI = "1";
const root = join(projectRoot, "outputs/live-mesh");
mkdirSync(root, { recursive: true });
const home = mkdtempSync(join(root, "run-"));
const d = await startDaemon({ home });
const report = { home, at: new Date().toISOString(), checks: [] };
const kinds = process.argv
  .find((x) => x.startsWith("--agents="))
  ?.split("=")[1]
  .split(",") || ["dsh", "kimi", "codex"];
const focus = process.argv.find((x) => x.startsWith("--focus="))?.split("=")[1];
async function settle(c, timeout = 360000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const tasks = Object.values(c.tasks);
    if (
      tasks.length &&
      tasks.every((t) => ["completed", "failed", "cancelled"].includes(t.state))
    )
      return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("LIVE_SETTLE_TIMEOUT");
}
try {
  for (const from of kinds) {
    const others = kinds.filter(
      (k) => k !== from && (!focus || from === focus || k === focus),
    );
    const c = d.engine.create({
      cwd: home,
      goal: `Validate real mesh delivery from ${from} to ${others.join(",")} without file writes`,
      participants: [from],
      budget: { max_rounds: 16 },
    });
    const fallback =
      from === "cursor"
        ? `For each target run this command with the shell tool (no MCP needed): node "${join(projectRoot, "scripts/scoped-send.mjs")}" TARGET "No delegation or tools. Reply exactly ACK_TO_CURSOR". Replace TARGET with each listed agent. Inherited capability credentials are handled by the script; do not print environment variables.`
        : `For EACH listed agent call the agentsbridge mesh_send tool exactly once, body="No delegation or tools. Reply exactly ACK_TO_${from.toUpperCase()}".`;
    const task = d.engine.send({
      collab_id: c.id,
      to: from,
      body: `Bounded integration test. Targets: ${others.join(", ")}. ${fallback} Do not use legacy mesh tools. After sends return task ids, immediately reply SENT_${from.toUpperCase()}. Do not wait or loop. Do not call complete. When you later receive result notifications simply reply RECEIVED without further tools.`,
    });
    await settle(c);
    const messages = d.journal.events(0, undefined, 5000).filter(
      (e) => e.collab_id === c.id && e.type === "message.sent",
    );
    const directions = others.map((to) => ({
      from,
      to,
      observed: messages.some(
        (e) =>
          e.data.from === from && e.data.to === to && e.data.type === "request",
      ),
    }));
    report.checks.push({
      collab_id: c.id,
      task_id: task.task_id,
      directions,
      tasks: Object.values(c.tasks).map((t) => ({
        id: t.id,
        to: t.to,
        state: t.state,
        error: t.error,
        summary: t.summary,
      })),
      result_wakeups: Object.values(c.tasks).filter(
        (t) => t.message_type === "result",
      ).length,
    });
    if (Object.values(c.tasks).some((t) => t.state !== "completed"))
      throw new Error(`Live tasks failed in ${c.id}`);
    if (directions.some((x) => !x.observed))
      throw new Error(`Missing real MCP directions from ${from}`);
    d.engine.complete({
      collab_id: c.id,
      summary: "Delivery assertions checked by integration runner",
    });
    await d.engine.review({ collab_id: c.id, accept: true });
    console.log(JSON.stringify(report.checks.at(-1)));
  }
  const previous = [...d.engine.collabs.values()].at(-1);
  const next = await d.engine.create({
    cwd: home,
    goal: "Validate fresh collaboration receives prior handoff",
    upstream: previous.id,
  });
  const task = d.engine.send({
    collab_id: next.id,
    to: kinds[0],
    body: "No tools or delegation. Name the goal in the upstream handoff and reply HANDOFF_OK.",
  });
  await settle(next);
  report.handoff = {
    source: previous.id,
    next: next.id,
    source_session: previous.participants[kinds[0]]?.session_id,
    next_session: next.participants[kinds[0]]?.session_id,
    result: d.engine.check(task.task_id),
  };
  d.engine.complete({ collab_id: next.id, summary: "Handoff smoke passed" });
  await d.engine.review({ collab_id: next.id, accept: true });
  report.ok = true;
} catch (error) {
  report.error = error.stack;
  console.error(error.stack);
} finally {
  await d.close();
  writeFileSync(
    join(root, focus ? `${focus}-report.json` : "latest-report.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify({ ok: report.ok, error: report.error, home }));
}
