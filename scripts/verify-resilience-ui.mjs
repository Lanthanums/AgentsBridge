import assert from "node:assert/strict";
import { historicalEvents } from "./desktop-qa-history.mjs";
import { saveScreenshot } from "./browser-run.mjs";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { stopThroughDialog } from "./desktop-qa-fixture.mjs";
import { verifyDesktopReplay } from "./desktop-qa-replay.mjs";
import { verifyDisplaySettings } from "./desktop-qa-settings.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";
import { desktopRequests } from "../src/desktop/request-contract.mjs";

if (isDirectRun(import.meta)) {
  const report = await verifyDesktopReplay({
    outputName: "resilience-ui",
    prefix: "ab-resilience-ui-",
    errorField: "renderer_errors",
    events: resilienceEvents,
    verify: verifyResilience,
  });
  const history = await verifyDesktopReplay({
    outputName: "archived-round",
    prefix: "ab-archived-",
    errorField: "renderer_errors",
    events: createEvent => historicalEvents(createEvent, projectRoot),
    verify: verifyHistoricalRound,
  });
  console.log(JSON.stringify({ ...report, archived: history.checks }));
}

/** @param {import("./desktop-qa-target.mjs").FixtureEvent} createEvent */
function resilienceEvents(createEvent) {
  /** @type {ReturnType<typeof createEvent>[]} */
  const records = [];
  /**
   * @param {string} type @param {Record<string, unknown>} data
   * @param {string | null} [task_id] @param {string | null} [agent]
   */
  function event(type, data, task_id = null, agent = null) {
    records.push(
      createEvent({
        seq: records.length + 1,
        id: `resilience-${records.length + 1}`,
        project_id: "qa",
        collab_id: "resilience",
        epoch: 1,
        task_id,
        agent,
        type,
        data,
      }),
    );
  }
  event("collaboration.started", {
    title: "限额与交付验证",
    goal: "保留结果并允许用户验收",
    reviewer: "user",
    cwd: projectRoot,
  });
  for (const agent of ["codex", "kimi"]) event("participant.joined", { agent });
  for (const agent of ["codex", "kimi"]) {
    event(
      "task.queued",
      { to: agent, from: "user", message_type: "request" },
      agent,
    );
    event("task.completed", { summary: "工作结果已记录" }, agent, agent);
  }
  event(
    "task.queued",
    { to: "codex", from: "kimi", message_type: "result", reply_to: "kimi" },
    "notification",
  );
  event("task.failed", { error: "usage_limit_reached" }, "notification", "codex");
  event(
    "result.notification_failed",
    { error: "usage_limit_reached", reply_to: "kimi", to: "codex" },
    "notification",
    "codex",
  );
  event("usage.recorded", { tokens: null, context_used: 4000 }, "codex", "codex");
  event("usage.recorded", { tokens: 7, cost_usd: -0.25, source: "核对样本" }, "kimi", "kimi");
  event("budget.exhausted", { reason: "usage_budget" });
  return records;
}

/** @param {import("./desktop-qa-replay.mjs").ReplayWindow} window */
async function verifyResilience({ page, nativeWindow, attachment }) {
  await page.getByRole("heading", { name: "AgentsBridge" }).waitFor();
  await page.evaluate(() => localStorage.setItem("ab.ghost", "on"));
  await page.reload();
  await page.getByRole("heading", { name: "AgentsBridge" }).waitFor();
  await verifyDisplaySettings(page, () =>
    saveScreenshot(page, attachment("settings.png")),
  );
  await page.evaluate((method) =>
    window.bridge.request(method, { count: 100 }), desktopRequests.replayNext,
  );
  const warning = page.getByText(/本轮预算已耗尽/);
  await warning.waitFor();
  await page
    .getByText(/结果已记录，回投未送达（usage_limit_reached）/)
    .waitFor();
  await page.getByRole("button", { name: "提交整轮验收" }).waitFor();
  await nativeWindow.evaluate((window) => window.blur());
  await page.mouse.move(1, 1);
  assert.equal(await page.locator("[data-ghost]").count(), 0);
  assert.equal(
    await page.locator(".note").evaluate((el) => getComputedStyle(el).opacity),
    "1",
  );
  assert.equal(await page.locator(".usage").innerText(), "已报 7 tokens");
  const row = page.getByText(/费用待核对 · -0.25 USD/);
  await row.scrollIntoViewIfNeeded();
  await page.getByText(/核对样本 .*未冲减派工预算/).waitFor();
  await saveScreenshot(page, attachment("pending-cost.png"));
  await warning.scrollIntoViewIfNeeded();
  assert.ok(await warning.evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  }), "the budget warning must be reachable in the scrollable note");
  await saveScreenshot(page, attachment("budget-and-review.png"));
  return {
    checks: [
      "ghost setting removed",
      "legacy ghost preference ignored after reload and blur",
      "remaining settings usable",
      "budget warning visible",
      "unverified amounts remain separate from the budget",
      "failed result notification permits user review",
      "no renderer errors",
    ],
  };
}

/** @param {import("./desktop-qa-replay.mjs").ReplayWindow} window */
async function verifyHistoricalRound({ page, nativeWindow, attachment }) {
  await nativeWindow.evaluate(window => window.setIgnoreMouseEvents(true));
  await page.getByText(/合作版本号超出可用范围/).waitFor();
  const stop = page.getByRole("button", { name: "模拟停止" });
  await stop.waitFor();
  assert.equal(await stop.evaluate(element => getComputedStyle(element).opacity), "1");
  await page.getByText(/合作版本号超出可用范围/).scrollIntoViewIfNeeded();
  assert.equal(await page.getByRole("button", { name: "追加任务" }).count(), 0);
  await saveScreenshot(page, attachment("restricted.png"));
  await stopThroughDialog(page, { replay: true });
  const restore = page.getByRole("button", { name: "返回原始回放" });
  await restore.waitFor();
  await saveScreenshot(page, attachment("simulation.png"));
  await restore.click();
  await restore.waitFor({ state: "hidden" });
  await stop.waitFor();
  await page.evaluate(method => window.bridge.request(method, { count: 3 }), desktopRequests.replayNext);
  await page.getByRole("button", { name: "核对交接后续做" }).click();
  const confirm = page.getByRole("button", { name: "确认以这份交接新建合作" });
  await confirm.waitFor();
  assert.match(await page.locator(".details pre").innerText(), /AgentsBridge/);
  await confirm.scrollIntoViewIfNeeded();
  await saveScreenshot(page, attachment("preview.png"));
  await confirm.click();
  await page.getByRole("heading", { name: "发起下一轮合作" }).waitFor();
  return { checks: ["historical emergency stop", "simulation restores original event boundary", "verified handoff before a separate draft"] };
}
