import assert from "node:assert/strict";
import { desktopRequests } from "../src/desktop/request-contract.mjs";
import { withFixtureCall } from "./desktop-qa-fixture.mjs";
import { pagingMessages, selectPagingHistory } from "./desktop-qa-history.mjs";
import { withCommandReplies } from "./desktop-qa-http.mjs";
import { waitForStep } from "./verification-step.mjs";

/**
 * @typedef {import("playwright").Page} Page
 * @typedef {import("./desktop-qa-target.mjs").FixtureDaemon} FixtureDaemon
 * @typedef {ReturnType<typeof import("./desktop-qa-http.mjs").controlDesktopRequests>} Requests
 * @typedef {import("./desktop-qa-report.mjs").DesktopQaProgress} DesktopQaProgress
 * @typedef {Pick<Requests, "disconnect">} PagingStreams
 */

/** @param {Page} page @param {FixtureDaemon} daemon @param {DesktopQaProgress} run */
async function verifyLiveMessageBoundary(page, daemon, run) {
  const { checks } = run;
  run.phase = "start the older message page at the visible live boundary";
  const liveHistory = pagingMessages(daemon.engine, "history-31");
  await selectPagingHistory(page, liveHistory.id);
  await page.getByRole("button", { name: "消息记录", exact: true }).click();
  const excerpts = page.locator(".timeline-excerpt");
  const olderMessages = page.getByRole("button", { name: "更早消息", exact: true });
  /** @param {number} i */
  const liveBody = (i) => `Live message boundary ${String(i).padStart(3, "0")}`;
  /** @param {number} i */
  const appendLive = (i) => liveHistory.record(liveBody(i));
  await excerpts.filter({ hasText: "History item 0000" }).waitFor();
  assert.equal(await olderMessages.isDisabled(), true);
  const reading = page.locator(".timeline-entry").filter({ hasText: "History item 0000" });
  await reading.locator("summary").click();
  await reading.locator("pre").waitFor();
  await page.getByLabel("关闭详情").click();
  await page.getByRole("button", { name: "消息记录", exact: true }).click();
  await reading.locator("pre").waitFor({ timeout: 3500 });
  assert.equal(await reading.evaluate(entry => entry instanceof HTMLDetailsElement && entry.open), true);
  checks.push("reopening the same round's timeline preserves the expanded message");

  for (let i = 1; i <= 100; i++) appendLive(i);
  await excerpts.filter({ hasText: liveBody(100) }).waitFor();
  assert.equal(await excerpts.count(), 100);
  assert.equal(await olderMessages.isEnabled(), true, "live overflow did not open the older message page");
  await olderMessages.click();
  await excerpts.filter({ hasText: "History item 0000" }).waitFor();
  assert.equal(await excerpts.count(), 2);
  await page.getByRole("button", { name: "回到最新", exact: true }).click();
  await excerpts.filter({ hasText: liveBody(100) }).waitFor();
  appendLive(101);
  appendLive(102);
  await excerpts.filter({ hasText: liveBody(102) }).waitFor();
  assert.equal(await excerpts.filter({ hasText: liveBody(3) }).count(), 1);
  assert.equal(await excerpts.filter({ hasText: liveBody(2) }).count(), 0);
  await olderMessages.click();
  await excerpts.filter({ hasText: "History item 0000" }).waitFor();
  assert.deepEqual((await excerpts.allTextContents()).map((entry) => entry.trim()).sort(), [
    "History item 0000", "History item 0001", liveBody(1), liveBody(2),
  ]);
}

/** @param {Page} page @param {FixtureDaemon} daemon @param {DesktopQaProgress} run */
async function verifyVisibleMessagePages(page, daemon, run) {
  const { checks } = run;
  run.phase = "fill the desktop history page with visible messages despite internal notifications";
  const notifications = pagingMessages(daemon.engine, "history-39");
  for (let i = 0; i < 105; i++)
    notifications.record(`Internal notification ${i}`, { internal: true });
  await selectPagingHistory(page, notifications.id);
  checks.push("live overflow exposes older messages and pagination starts below the visible boundary without skipping");

  await page.getByRole("button", { name: "消息记录", exact: true }).click();
  await page
    .locator(".timeline-excerpt")
    .filter({ hasText: "History item 0259" })
    .waitFor({ timeout: 4000 });
  assert.equal(await page.getByText(/Internal notification/).count(), 0);
  assert.equal(await page.locator(".timeline-entry").count(), 100);
  await page.getByRole("button", { name: "更早消息", exact: true }).click();
  await page
    .locator(".timeline-excerpt")
    .filter({ hasText: "History item 0060" })
    .waitFor();
  assert.equal(await page.locator(".timeline-entry").count(), 100);
  await page.getByRole("button", { name: "更早消息", exact: true }).click();
  await page
    .locator(".timeline-excerpt")
    .filter({ hasText: "History item 0000" })
    .waitFor();
  assert.equal(await page.locator(".timeline-entry").count(), 60);
  assert.equal(
    await page
      .getByRole("button", { name: "更早消息", exact: true })
      .isDisabled(),
    true,
  );
  await page.getByRole("button", { name: "回到最新", exact: true }).click();
  await page
    .locator(".timeline-excerpt")
    .filter({ hasText: "History item 0259" })
    .waitFor();
  checks.push(
    "100/100/60 history pages replace one another and can return to latest",
  );
  checks.push("internal notifications do not consume slots in the desktop message history");
}

/**
 * The desktop reconnects independently of the test runner. Let it refresh
 * history, but withhold the next stream headers until offline work finishes.
 * @param {Page} page @param {PagingStreams} requests
 * @param {() => unknown} [whileOffline]
 */
export async function verifyPagingReconnect(page, requests, whileOffline) {
  const online = page.getByText("本地事件流已连接", { exact: true });
  await online.waitFor();
  const gate = requests.disconnect();
  try {
    await page.getByText("离线 · 查看已落盘记录", { exact: true }).waitFor({ timeout: 4500 });
    await whileOffline?.();
  } finally {
    gate.release();
  }
  await online.waitFor({ timeout: 5000 });
  assert.ok(gate.reconnected(),
    "the desktop reported online without a new open event stream");
}

// Keep one live session. The latest visible message opens a command page,
// and each reconnect or overflow acts on the page the last step committed.
/**
 * @param {Page} page @param {FixtureDaemon} daemon
 * @param {PagingStreams} requests @param {DesktopQaProgress} run
 */
export async function verifyPagedDetails(page, daemon, requests, run) {
  const { checks } = run;
  await verifyLiveMessageBoundary(page, daemon, run);
  await verifyVisibleMessagePages(page, daemon, run);

  run.phase = "open the command page while a newer live update arrives";
  const latestMessage = page.locator(".timeline-entry").filter({
    hasText: "History item 0259",
  });
  const commandCards = page.locator(".command-card");
  const commandRound = daemon.engine.get("history-39");
  /** @param {string} id @param {string} command */
  const emitCommand = (id, command) => daemon.engine.record(
    commandRound,
    "command.completed",
    { id, command, exit_code: 0 },
    { task_id: "task-39", agent: "codex" },
  );
  await verifyCommandPages();
  await verifyCommandReconnect();
  await verifyCommandOverflow();

  async function verifyCommandPages() {
    const updated = commandCards.filter({ hasText: "Fixture command 103 live update" });
    await withCommandReplies(daemon.server, "task-39", "latest", async ({ next }) => {
      await latestMessage.locator("summary").click();
      await latestMessage.getByRole("button", { name: /查看消息详情/ }).click();
      await next("command page did not reach the fixture");
      emitCommand("fixture-command-103", "Fixture command 103 live update");
      await updated.waitFor({ timeout: 4000 });
    });
    run.phase = "recover cold sparse command fields from the selected history page";
    await commandCards.filter({ hasText: "Fixture command 104" }).waitFor({ timeout: 5000 });
    assert.equal(await updated.isVisible(), true, "the page response replaced a newer command");
    assert.equal(await commandCards.count(), 100);
    const commandClock = await commandCards.filter({ hasText: "Fixture command 104" })
      .locator("small").textContent();
    assert.ok(Number(commandClock?.match(/已运行 (\d+) 秒/)?.[1]) >= 590);
    assert.match(commandClock ?? "", /未记录结束/);
    assert.doesNotMatch(commandClock ?? "", /执行中/);
    checks.push("a paged legacy command preserves elapsed time at the last observation after the task ends");
    checks.push("cold command history restores the previously recorded command text of a sparse row");
    for (const error of ["Fixture command page unavailable", "INVALID_HISTORY_REPLY"]) {
      let failedOlder = false;
      await withFixtureCall(daemon.journal, "commandHistory", (options, proceed) => {
        if (options.task_id !== "task-39" || !options.before || failedOlder) return proceed();
        failedOlder = true;
        if (error !== "INVALID_HISTORY_REPLY") throw new Error(error);
        const reply = proceed();
        return { ...reply, events: reply.events.map(event => ({ ...event, collab_id: "history-38" })) };
      }, async () => {
        await page.getByRole("button", { name: "更早命令", exact: true }).click();
        const commandError = page.getByRole("alert").filter({ hasText: error });
        await commandError.waitFor({ timeout: 4000 });
        assert.equal(await commandCards.count(), 100);
        assert.ok(await page.getByRole("button", { name: "较新命令" }).isDisabled());
        if (error !== "INVALID_HISTORY_REPLY") await commandError.getByLabel("关闭错误").click();
      });
    }
    checks.push("unavailable or foreign command pages leave the committed cursor and rows unchanged");
    await page.getByRole("button", { name: "更早命令", exact: true }).click();
    await commandCards.filter({ hasText: "Fixture command 000" }).waitFor();
    assert.equal(await page.getByRole("alert").filter({ hasText: "INVALID_HISTORY_REPLY" }).count(), 0,
      "a successful retry left its old command failure visible");
    checks.push("retrying the same command page retires its previous failure");
    assert.equal(await commandCards.count(), 5);
    assert.ok(await page.getByRole("button", { name: "更早命令" }).isDisabled());
    emitCommand("fixture-extra-command", "Fixture newest unrelated command");
    emitCommand("fixture-command-0", "Fixture command 000 live update");
    await commandCards.filter({ hasText: "Fixture command 000 live update" }).waitFor({ timeout: 4000 });
    assert.equal(await commandCards.count(), 5);
    const unrelated = commandCards.filter({ hasText: "Fixture newest unrelated command" });
    assert.equal(await unrelated.isVisible(), false);
    await page.getByRole("button", { name: "较新命令", exact: true }).click();
    await commandCards.filter({ hasText: "Fixture command 104" }).waitFor();
    await unrelated.waitFor();
    assert.equal(await commandCards.count(), 100);
    checks.push("message detail replaces command pages in both directions");
    checks.push("a legacy command start and its explicit default identity occupy one history row");
    checks.push("delayed command pages retain newer updates and older pages keep their membership");
    run.phase = "recover the row displaced from a full command page";
    const displaced = await commandCards.first().locator("code").innerText();
    const displacedCard = commandCards.getByText(displaced, { exact: true });
    const newcomer = commandCards.getByText("Fixture overflow newcomer", { exact: true });
    emitCommand("fixture-overflow", "Fixture overflow newcomer");
    await newcomer.waitFor({ timeout: 4000 });
    assert.equal(await commandCards.count(), 100);
    assert.equal(await displacedCard.count(), 0);
    await page.getByRole("button", { name: "更早命令", exact: true }).click();
    await displacedCard.waitFor({ timeout: 4000 });
    assert.equal(await newcomer.count(), 0);
    await page.getByRole("button", { name: "较新命令", exact: true }).click();
    await newcomer.waitFor({ timeout: 4000 });
    assert.equal(await displacedCard.count(), 0);
    checks.push("opening older commands recovers the row just displaced by a new live command");
  }

  async function verifyCommandReconnect() {
    run.phase = "reconnect with the latest command page open";
    await page.getByText("本地事件流已连接", { exact: true }).waitFor();
    const knownCommand = commandCards.filter({ hasText: "Fixture command 104" });
    const sparse = daemon.engine.record(commandRound, "command.completed", {
      id: "tool", exit_code: 17, native_status: "failed", summary: "Output from the previous run",
    }, { task_id: "task-39", agent: "codex" });
    await knownCommand.getByText("exit 17 · failed", { exact: true }).waitFor({ timeout: 4000 });
    const stored = daemon.journal.commandHistory({ task_id: "task-39" }).events.find(({ id }) => id === sparse.id);
    assert.ok(stored?.data && typeof stored.data === "object");
    assert.equal(Object.hasOwn(stored.data, "command"), false);
    const settledOffline = commandCards.filter({ hasText: "Fixture command 102" });
    assert.equal(await settledOffline.count(), 1);
    await verifyPagingReconnect(page, requests, () => {
      daemon.engine.record(commandRound, "command.completed", {
        id: "fixture-command-102", exit_code: 18, native_status: "failed",
      }, { task_id: "task-39", agent: "codex" });
      emitCommand("fixture-command-103", "Fixture command 103 settled while offline");
    });
    await commandCards.filter({ hasText: "Fixture command 103 settled while offline" })
      .waitFor({ timeout: 4000 });
    assert.equal(await knownCommand.getByText("exit 17 · failed", { exact: true }).count(), 1,
      "the same sparse command event replaced fields already known to the renderer");
    assert.equal(await settledOffline.getByText("exit 18 · failed", { exact: true }).count(), 1,
      "the offline settlement replaced fields already known to the renderer");
    assert.equal(await commandCards.count(), 100);
    checks.push("open command detail recovers updates written while the stream was offline");
    checks.push("same-sequence and offline sparse settlements keep observed command text during reconnect");

    run.phase = "separate restarted commands that share a start timestamp";
    const firstStartedAt = daemon.journal.commandHistory({ task_id: "task-39" }).started_at_by_event?.[sparse.id];
    assert.ok(firstStartedAt);
    await knownCommand.getByText("Output from the previous run", { exact: true }).waitFor();
    await verifyPagingReconnect(page, requests, () => {
      daemon.engine.record(commandRound, "command.started", {
        id: "tool", command: "Restarted command at the same timestamp", started_at: firstStartedAt,
      }, { task_id: "task-39", agent: "codex" });
      daemon.engine.record(commandRound, "command.completed", {
        id: "tool", exit_code: 19,
      }, { task_id: "task-39", agent: "codex" });
    });
    const rerun = commandCards.filter({ hasText: "Restarted command at the same timestamp" });
    const rerunStatus = rerun.locator("small").filter({ hasText: "exit 19" });
    await rerunStatus.waitFor({ timeout: 4000 });
    assert.equal(await rerun.locator("pre").textContent(), "暂无输出");
    assert.equal(await rerunStatus.textContent(), "尝试次数未知 · exit 19 · 已结算");
    checks.push("history and live caches separate command runs with the same native ID and start timestamp");

    run.phase = "reconnect with an older command page open";
    /** @type {PromiseWithResolvers<number | null | undefined>} */
    const oldPage = Promise.withResolvers();
    /** @type {(number | null | undefined)[]} */
    const commandPageCursors = [];
    await withFixtureCall(daemon.journal, "commandHistory", (options, proceed) => {
      if (options.task_id === "task-39") {
        commandPageCursors.push(options.before);
        if (commandPageCursors.length === 2) oldPage.resolve(options.before);
      }
      return proceed();
    }, async () => {
      await page.getByRole("button", { name: "更早命令", exact: true }).click();
      await commandCards.filter({ hasText: "Fixture command 001" }).waitFor();
      await verifyPagingReconnect(page, requests, () => {
        emitCommand("fixture-command-1", "A newer command settled meanwhile");
      });
      const before = await waitForStep(oldPage.promise, "the older command page was not refreshed");
      assert.ok(Number.isSafeInteger(before));
      assert.equal(before, commandPageCursors[0]);
      await commandCards.filter({ hasText: "Fixture command 001" })
        .waitFor({ state: "hidden", timeout: 4000 });
      assert.equal(await commandCards.filter({ hasText: "A newer command settled meanwhile" }).isVisible(), false);
      assert.equal(await page.getByRole("button", { name: "较新命令" }).isEnabled(), true);
      await page.getByRole("button", { name: "较新命令", exact: true }).click();
      await commandCards.filter({ hasText: "A newer command settled meanwhile" }).waitFor();
      assert.deepEqual(commandPageCursors, [before, before, undefined]);
    });
    checks.push("command detail reconnect refreshes the committed older cursor without jumping");
  }

  async function verifyCommandOverflow() {
    run.phase = "retain updates on an older command page during a live burst";
    await page.getByRole("button", { name: "更早命令", exact: true }).click();
    await commandCards.filter({ hasText: "Fixture command 002" }).waitFor();
    const olderCount = await commandCards.count();
    emitCommand("fixture-command-2", "Fixture older command retained after live burst");
    const retainedUpdate = commandCards.filter({ hasText: "Fixture older command retained after live burst" });
    await retainedUpdate.waitFor({ timeout: 4000 });
    for (let index = 0; index < 105; index++)
      emitCommand(`fixture-burst-${index}`, `Fixture burst newcomer ${index}`);
    emitCommand("fixture-command-3", "Fixture older page burst marker");
    await commandCards.filter({ hasText: "Fixture older page burst marker" }).waitFor({ timeout: 4000 });
    assert.equal(await retainedUpdate.isVisible(), true, "unrelated live commands removed a committed row update");
    assert.equal(await commandCards.count(), olderCount);
    checks.push("a committed older command row stays updated after overflowing the live cache");
    run.phase = "update command detail opened from an older message page";
    await page.getByLabel("关闭详情").click();
    await page.getByRole("button", { name: "消息记录", exact: true }).click();
    await page.getByRole("button", { name: "更早消息", exact: true }).click();
    const olderMessage = page.locator(".timeline-entry").filter({ hasText: "History item 0159" });
    await olderMessage.locator("summary").click();
    await olderMessage.getByRole("button", { name: /查看消息详情/ }).click();
    await commandCards.filter({ hasText: "Fixture older page burst marker" }).waitFor();
    emitCommand("fixture-command-3", "Fixture command updated while browsing older messages");
    await commandCards.filter({ hasText: "Fixture command updated while browsing older messages" }).waitFor();
    checks.push("older message pages keep their messages while command detail receives live updates");
    run.phase = "separate retry attempts with a repeated native tool id";
    const owner = { task_id: "task-39", agent: "codex" };
    const same = { id: "retry-example", run: 1 };
    daemon.engine.record(commandRound, "command.completed", {
      ...same, attempt: 1, command: "Previous attempt command", summary: "Old output", exit_code: 1,
    }, owner);
    daemon.engine.record(commandRound, "command.started", {
      ...same, attempt: 2, command: "Second attempt command",
    }, owner);
    const second = commandCards.filter({ hasText: "Second attempt command" });
    await second.waitFor({ timeout: 4000 });
    assert.match(await second.locator("small").innerText(), /第 2 次尝试/);
    assert.equal(await second.locator("pre").innerText(), "暂无输出");
    const first = commandCards.filter({ hasText: "Previous attempt command" });
    assert.match(await first.locator("small").innerText(), /第 1 次尝试/);
    assert.equal(await first.locator("pre").innerText(), "Old output");
    checks.push("a reused tool ID shows each attempt separately and never borrows output");
    run.phase = "publish command deltas covered by a message snapshot cursor";
    const staleCommandPage = daemon.journal.commandHistory({ task_id: "task-39" });
    let injected = false;
    const verifyRefresh = () => withCommandReplies(daemon.server, "task-39", "latest", async ({ next }) => {
      await page.evaluate((method) => window.bridge.request(method, { direction: "latest" }), desktopRequests.historyPage);
      assert.ok(injected, "the fixture did not inject a command before the snapshot cursor was selected");
      await next("the command refresh did not reach the fixture");
      await commandCards.filter({ hasText: "Fixture command covered by a message snapshot cursor" }).waitFor({ timeout: 4000 });
    });
    await withFixtureCall(daemon.journal, "collaborations", (_, proceed) => {
      const index = proceed();
      if (!injected) {
        injected = true;
        emitCommand("fixture-command-3", "Fixture command covered by a message snapshot cursor");
      }
      return index;
    }, () => withFixtureCall(daemon.journal, "commandHistory", (options, proceed) =>
      options.task_id === "task-39" && !options.before ? staleCommandPage : proceed(), verifyRefresh));
    checks.push("a command covered by the message snapshot arrives before a delayed command refresh returns");
    run.phase = "refresh an older command read whose pending updates overflowed";
    await withCommandReplies(daemon.server, "task-39", "older", async ({ next, cursors }) => {
      await page.getByRole("button", { name: "更早命令", exact: true }).click();
      const first = await next("the older command read did not reach the fixture");
      for (let index = 0; index < 101; index++)
        emitCommand(`fixture-pending-${index}`, `Fixture pending newcomer ${index}`);
      await commandCards.filter({ hasText: "Fixture pending newcomer 100" }).waitFor();
      first.release();
      const retry = await next("the overflowed command read was not retried");
      const data = retry.page.events[0]?.data;
      assert.ok(data && typeof data === "object" && "command" in data && typeof data.command === "string");
      retry.release();
      await commandCards.filter({ hasText: data.command }).waitFor();
      assert.deepEqual(cursors, [cursors[0], cursors[0]]);
    });
    checks.push("overflow while an older command read is pending retries the same cursor before committing");
    run.phase = "keep the committed page when the retried command read also overflows";
    await page.getByRole("button", { name: "较新命令", exact: true }).click();
    await commandCards.filter({ hasText: "Fixture pending newcomer 100" }).waitFor();
    await withCommandReplies(daemon.server, "task-39", "older", async ({ next, cursors }) => {
      await page.getByRole("button", { name: "更早命令", exact: true }).click();
      for (let round = 0; round < 2; round++) {
        const hold = await next("the held command read did not start");
        for (let index = 0; index < 101; index++)
          emitCommand(`fixture-repeat-${round}-${index}`, `Fixture repeat ${round} newcomer ${index}`);
        await commandCards.filter({ hasText: `Fixture repeat ${round} newcomer 100` }).waitFor();
        hold.release();
      }
      const overflowError = page.getByRole("alert").filter({ hasText: "命令持续更新，请重试加载命令记录。" });
      await overflowError.waitFor({ timeout: 4000 });
      assert.deepEqual(cursors, [cursors[0], cursors[0]]);
      assert.ok(await page.getByRole("button", { name: "较新命令", exact: true }).isDisabled());
      assert.equal(await commandCards.count(), 100);
      await overflowError.getByLabel("关闭错误").click();
    });
    checks.push("a second pending overflow leaves the current command page visible and allows a retry");
  }
}
