import { fixtureEventLines } from "./fixture-events.mjs";
import { ensureGeneratedDirectory } from "./generated-directory.mjs";
import { parseArgs } from "node:util";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { publishGeneratedFiles } from "./generated-files.mjs";
import { acquireOutputLock } from "./output-lock.mjs";
import { withSyncCleanup } from "../src/bridge/system-errors.mjs";
import { contentSha256 } from "../src/bridge/content-digest.mjs";
import { join } from "node:path";
import { replayBundle } from "../src/bridge/runtime-descriptor.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";
import { createEvent } from "../src/bridge/event-envelope.mjs";

if (isDirectRun(import.meta)) {
  parseArgs();
  const { path: dir, assertCurrent } = ensureGeneratedDirectory(projectRoot, replayBundle.directory);
  const artifact = join(dir, "审查说明.md");
  const content =
    "# 并发边界审查\n\n回放样例：覆盖停止屏障、重复投递、空队列与 epoch。\n";
  const file = {
    path: replayBundle.directory + "/审查说明.md",
    sha256: contentSha256(content),
    summary: "并发边界与取消路径的审查说明",
    shared: true,
  };
  const handoff = join(dir, "handoff.json");
  const handoffText = JSON.stringify({
    goal: "审查 Parser 并发边界",
    completed: ["12 项回归通过", "交付审查说明"],
    decisions: ["停止为终态"],
    unfinished: [],
    artifacts: [file],
    context_suggestions: ["下一轮新开 CLI 会话"],
  }, null, 2) + "\n";
  /** @type {ReturnType<typeof createEvent>[]} */
  const list = [];
  let seq = 0;
  const base = Date.now() - 30000;
  /**
   * @param {string} type @param {Record<string, unknown>} data
   * @param {Pick<import("../src/bridge/event-envelope.mjs").EventOptions, "agent" | "task_id">} [extra]
   */
  function event(type, data, extra = {}) {
    list.push(
      createEvent({
        seq: ++seq,
        id: `replay-${seq}`,
        time: new Date(base + seq * 1000).toISOString(),
        project_id: "replay-project",
        collab_id: "replay-parser",
        epoch: 1,
        type,
        data,
        ...extra,
      }),
    );
  }
  event("collaboration.started", {
    title: "Parser 并发审查",
    goal: "审查 Parser 并发边界",
    cwd: replayBundle.directory,
    reviewer: "user",
  });
  event("participant.joined", { agent: "codex" });
  event("participant.joined", { agent: "dsh" });
  event(
    "agent.state",
    {
      state: "thinking",
      inferred: true,
      silent_since: new Date(base - 18000).toISOString(),
    },
    { agent: "codex" },
  );
  event(
    "agent.state",
    { state: "tool", action: "运行并发测试" },
    { agent: "dsh" },
  );
  event(
    "message.sent",
    {
      from: "codex",
      to: "dsh",
      type: "request",
      body: "检查并发边界；运行回归测试并汇总取消路径。",
    },
    { task_id: "replay-task-1" },
  );
  event(
    "command.started",
    {
      id: "cmd-1",
      command: "node --test tests/mesh.test.mjs",
      started_at: new Date(base).toISOString(),
    },
    { agent: "dsh", task_id: "replay-task-1" },
  );
  event(
    "usage.recorded",
    { tokens: 18000, cost_usd: null, duration_ms: 8000 },
    { agent: "codex" },
  );
  event("participant.joined", { agent: "kimi" });
  event(
    "message.sent",
    {
      from: "dsh",
      to: "codex",
      type: "result",
      body: "并发测试 12 项通过。空队列取取消路径的复核已交给 Kimi。",
    },
    { agent: "dsh", task_id: "replay-task-1" },
  );
  event(
    "command.completed",
    {
      id: "cmd-1",
      command: "node --test tests/mesh.test.mjs",
      exit_code: 0,
      summary: "12 passed",
      output_ref: { path: file.path },
      native_status: "completed",
    },
    { agent: "dsh", task_id: "replay-task-1" },
  );
  event("artifact.delivered", file, { agent: "kimi", task_id: "replay-task-1" });
  event(
    "message.sent",
    {
      from: "kimi",
      to: "dsh",
      type: "request",
      body: "审查说明.md 已交付，请核对空队列与取消屏障。",
    },
    { agent: "kimi", task_id: "replay-task-1" },
  );
  event("agent.state", { state: "working" }, { agent: "kimi" });
  event("review.requested", { summary: "回放交付就绪", reviewer: "user" });
  event("collaboration.state", { state: "done" });
  event("handoff.generated", {
    path: replayBundle.directory + "/handoff.json",
    sha256: contentSha256(handoffText),
    summary: "12 项回归通过；并发边界审查说明已交付。",
    status: "done",
  });
  const lock = acquireOutputLock(projectRoot, join(projectRoot, "outputs/replay-writer.sqlite"), { wait: true });
  withSyncCleanup(() => publishGeneratedFiles([
    { path: artifact, content },
    { path: handoff, content: handoffText },
    { path: join(dir, replayBundle.index), content: fixtureEventLines(list) },
  ], {
    label: "Replay",
    checkOutput() {
      lock.assertCurrent();
      assertCurrent();
    },
  }), lock.release);
  console.log(`Wrote ${list.length} replay events`);
}
