import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { withFixtureCall } from "./desktop-qa-fixture.mjs";
import { pagingMessages, selectPagingHistory } from "./desktop-qa-history.mjs";
import { withSummaryCounts } from "./desktop-qa-interaction.mjs";

// Use the same live window throughout. Each scenario returns to the latest
// collaboration before the next one reads from the seeded history.
/**
 * @typedef {Awaited<ReturnType<typeof import("./desktop-qa-fixture.mjs").captureDesktopActions>>} Actions
 * @typedef {ReturnType<typeof import("./desktop-qa-history.mjs").seedPagingHistory>} History
 * @param {import("playwright").Page} page
 * @param {import("./desktop-qa-target.mjs").FixtureDaemon} daemon
 * @param {Pick<Actions, "verifyArtifact" | "verifyCopy">} actions
 * @param {Pick<History, "accepted" | "historical" | "reference" | "writeDelivery">} history
 * @param {import("./desktop-qa-report.mjs").DesktopQaProgress} run
 */
export async function verifyHistoryRecords(page, daemon, actions, history, run) {
  const { checks } = run;
  const { accepted, historical, reference, writeDelivery } = history;
  await verifyRecordedReview();
  await verifyMessageContent();
  await verifyMessageArrivals();
  await verifyArtifactAndHandoff();
  await verifyHistoricalNotices();
  await verifyProgressAndBudget();

  async function verifyRecordedReview() {
    run.phase = "verify recorded review feedback and acceptance";
    await selectPagingHistory(page, "history-37");
    await page.getByRole("alert").filter({ hasText: "Fixture review requests a revised output" }).waitFor({ timeout: 4000 });
    await selectPagingHistory(page, "history-39");
    checks.push("message-only history retains the feedback from a declined review");

    run.phase = "verify the accepted version in historical artifact details";
    await selectPagingHistory(page, "history-34");
    const acceptedFile = page.getByRole("button", { name: accepted.name });
    await acceptedFile.filter({ hasText: "已验收" }).waitFor({ timeout: 4000 });
    await acceptedFile.click();
    await page.locator(".detail-artifact").getByText("此版本已验收", { exact: true }).waitFor({ timeout: 4000 });
    await page.getByLabel("关闭详情").click();
    await selectPagingHistory(page, "history-39");
    checks.push("historical artifact cards retain acceptance granted by the collaboration review");
  }

  async function verifyMessageContent() {
    run.phase = "verify a content-addressed message preview before exposing full text";
    const references = pagingMessages(daemon.engine, "history-30");
    const summary = "Fixture reference summary";
    const fullText = "Original fixture message with verified reference contents.";
    const damaged = fullText.replace("Original", "Modified");
    const body = reference(daemon.journal, fullText);
    body.damage(damaged);
    references.record(summary, { full_ref: body.reference });
    await selectPagingHistory(page, references.id);
    await page.getByRole("button", { name: "消息记录", exact: true }).click();
    const referenced = page.locator(".timeline-entry").filter({ has: page.getByText(summary, { exact: true }) });
    const fullPreview = referenced.locator("pre");
    const invalidReference = referenced.getByText("完整正文暂时无法读取", { exact: true });
    const copyReference = referenced.getByRole("button", { name: "复制原文", exact: true });
    await referenced.locator("summary").click();
    await invalidReference.or(fullPreview.getByText(damaged, { exact: true })).waitFor({ timeout: 4000 });
    assert.equal(await fullPreview.textContent(), summary);
    assert.equal(await copyReference.isDisabled(), true);
    run.phase = "share verified message detail text with copy";
    await referenced.getByRole("button", { name: "查看消息详情" }).click();
    const detailMessage = page.locator(".detail-message");
    const detailCopy = detailMessage.getByRole("button", { name: "复制原文" });
    assert.equal(await detailCopy.isDisabled(), true, "message detail can copy before the reference is verified");
    await detailMessage.getByText("完整正文暂时无法读取", { exact: true }).waitFor();
    assert.equal(await detailMessage.locator(".message-original").textContent(), summary);
    body.restore();
    await detailMessage.getByRole("button", { name: "重试读取原文", exact: true }).click();
    await detailMessage.locator(".message-original").getByText(fullText, { exact: true }).waitFor();
    assert.equal(await detailCopy.isEnabled(), true);
    await actions.verifyCopy(fullText, async () => {
      body.damage(damaged);
      await detailCopy.click();
    });
    body.restore();
    await page.getByLabel("关闭详情").click();
    await page.getByRole("button", { name: "消息记录", exact: true }).click();
    await referenced.locator("summary").click();
    await fullPreview.getByText(fullText, { exact: true }).waitFor({ timeout: 4000 });
    assert.equal(await copyReference.isEnabled(), true);

    run.phase = "share complete inline message text across previews and details";
    const inlineText = "短正文 🌿";
    const redundant = reference(daemon.journal, inlineText);
    redundant.remove();
    references.record(inlineText, { full_ref: redundant.reference });
    const inline = page.locator(".timeline-entry").filter({ has: page.getByText(inlineText, { exact: true }) });
    await inline.locator("summary").click();
    assert.equal(await inline.getByRole("button", { name: "复制原文", exact: true }).isEnabled(), true);
    await inline.getByRole("button", { name: "查看消息详情" }).click();
    assert.equal(await detailMessage.locator(".message-original").textContent(), inlineText);
    assert.equal(await detailCopy.isEnabled(), true, "detail depends on a redundant attachment for complete inline text");
    await page.getByLabel("关闭详情").click();
    await selectPagingHistory(page, "history-39");
    checks.push("a damaged content-addressed message stays on its summary until a verified copy is available");
    checks.push("message detail retries a failed reference and copies its already displayed text");
    checks.push("message preview and detail use complete inline UTF-8 text when its redundant attachment is missing");
  }

  async function verifyMessageArrivals() {
    run.phase = "open only the selected message with a repeated payload ID";
    const messages = pagingMessages(daemon.engine, "history-29");
    messages.record("First independently keyed message", { id: "repeated-payload-id" });
    messages.record("Second independently keyed message", { id: "repeated-payload-id", from: "kimi", to: "codex" });
    await selectPagingHistory(page, messages.id);
    const forwardChip = page.getByRole("button", { name: "Codex 到 Kimi 结果", exact: true });
    const reverseChip = page.getByRole("button", { name: "Kimi 到 Codex 结果", exact: true });
    await forwardChip.click();
    assert.equal(await forwardChip.getAttribute("aria-expanded"), "true");
    assert.equal(await reverseChip.getAttribute("aria-expanded"), "false", "two events with one payload ID opened together");
    await forwardChip.click();
    checks.push("messages with the same payload ID keep independent popovers");

    run.phase = "keep a visible arrival fresh after a burst of hidden notifications";
    const freshBody = "Visible arrival before hidden notifications";
    messages.record(freshBody);
    for (let i = 0; i < 70; i++) messages.record(`Hidden notification ${i}`, { internal: true });
    await forwardChip.locator(".chip-preview").filter({ hasText: freshBody }).waitFor({ timeout: 4000 });
    await page.locator('.graph-edge[data-fresh="true"]').waitFor({ timeout: 1200 });
    await selectPagingHistory(page, "history-39");
    checks.push("hidden notifications do not evict a visible message's arrival cue");
  }

  async function verifyArtifactAndHandoff() {
    run.phase = "open and reveal an artifact outside the live event buffer";
    await page.getByRole("button", { name: historical.name }).click();
    await actions.verifyArtifact(historical.path, async () => {
      await page.getByRole("button", { name: /打开文件/ }).click();
      await page.getByRole("button", { name: /所在目录/ }).click();
    });
    await page.getByLabel("关闭详情").click();
    checks.push(
      "both open and reveal resolve a verified historical artifact outside the live event buffer",
    );

    run.phase = "recover a missing handoff after cleanup";
    await page.getByRole("button", { name: "重试清理与交接" }).click();
    await page.getByRole("button", { name: "查看交接", exact: true }).waitFor();
    const repaired = daemon.engine.get("history-39");
    assert.equal(repaired.state, "done");
    assert.equal(repaired.epoch, 1);
    assert.equal(repaired.processes?.verified, true);
    const handoff = repaired.handoff;
    assert.ok(handoff?.path, "cleanup succeeded without publishing the handoff");
    assert.equal(JSON.parse(readFileSync(handoff.path, "utf8")).collab_id, repaired.id);
    const handoffEvent = daemon.journal.find(handoff.event_id);
    assert.ok(handoffEvent);
    assert.equal(handoffEvent.type, "handoff.generated");
    assert.equal(handoffEvent.collab_id, repaired.id);
    assert.ok(handoffEvent.time);
    assert.equal(handoffEvent.time, handoff.time);
    checks.push("a reopened terminal collaboration can recover a missing handoff in the desktop");

    run.phase = "evict the repaired collaboration from the live cache";
    for (let i = 0; i < 24; i++) daemon.engine.get(`history-${i}`);
    assert.equal(daemon.engine.cachedCollaborationIds().has(repaired.id), false);
    run.phase = "gate handoff copy on the loaded content and recover a failed read";
    const handoffDetail = page.locator(".detail-handoff");
    const handoffCopy = handoffDetail.getByRole("button", { name: "复制交接", exact: true });
    await withFixtureCall(daemon.journal, "handoffReference", (path, proceed) => {
      return path !== handoff.path ? proceed() : undefined;
    }, async () => {
      await page.getByRole("button", { name: "查看交接", exact: true }).click();
      await handoffDetail.getByText("交接记录暂时无法读取", { exact: true }).waitFor({ timeout: 4000 });
      assert.equal(await handoffCopy.isDisabled(), true);
    });
    await handoffDetail.getByRole("button", { name: "重试读取交接", exact: true }).click();
    await handoffDetail.locator("pre").filter({ hasText: repaired.id }).waitFor({ timeout: 4000 });
    assert.equal(await handoffCopy.isEnabled(), true);
    await page.getByLabel("关闭详情").click();
    checks.push("the desktop reads a published handoff after its collaboration is evicted");
    checks.push("handoff details can retry a failed read and enable copying only when text is ready");

    run.phase = "gate the next collaboration on verified process cleanup";
    const pending = daemon.engine.get("history-38");
    daemon.engine.record(pending, "collaboration.state", { state: "done", cleanup_pending: true });
    daemon.engine.tryHandoff(pending);
    await selectPagingHistory(page, pending.id);
    const pendingResume = page.getByRole("button", {
      name: "等待进程回收确认…",
      exact: true,
    });
    await pendingResume.waitFor({ timeout: 4000 });
    assert.equal(await pendingResume.isDisabled(), true);
    daemon.engine.record(pending, "processes.terminated", { verified: true, failures: [] });
    const resume = page.getByRole("button", { name: "发起下一轮合作", exact: true });
    await resume.waitFor();
    assert.equal(await resume.isEnabled(), true);
    await selectPagingHistory(page, "history-39");
    assert.equal(await page.locator(".handoff-title time").getAttribute("datetime"), handoffEvent.time);
    checks.push("the desktop waits for process cleanup before enabling a new collaboration from a handoff");
    checks.push("a handoff keeps its published time when reopening its message-only history");

    run.phase = "read each published handoff by version";
    const restored = daemon.engine.get(repaired.id);
    daemon.engine.record(restored, "decision.recorded", { text: "Latest handoff only" });
    daemon.engine.tryHandoff(restored);
    const latest = restored.handoff;
    assert.ok(latest?.path && latest.path !== handoff.path);
    await page.locator(`.handoff-title time[datetime="${latest.time}"]`).waitFor({ timeout: 4000 });
    await page.getByRole("button", { name: "查看交接", exact: true }).click();
    await handoffDetail.locator("pre").filter({ hasText: "Latest handoff only" }).waitFor({ timeout: 4000 });
    await handoffDetail.getByRole("button", { name: "查看上一版", exact: true }).click();
    await handoffDetail.locator("pre").filter({ hasText: repaired.id }).waitFor({ timeout: 4000 });
    assert.equal(await handoffDetail.locator("pre").textContent(), readFileSync(handoff.path, "utf8"));
    await handoffDetail.getByRole("button", { name: "查看最新版", exact: true }).click();
    await handoffDetail.locator("pre").filter({ hasText: "Latest handoff only" }).waitFor({ timeout: 4000 });
    await page.getByLabel("关闭详情").click();
    checks.push("the original handoff opens by digest and the latest version remains directly accessible");
  }

  async function verifyHistoricalNotices() {
    run.phase = "restore notification warnings for message-only history";
    await selectPagingHistory(page, "history-36");
    await page.getByRole("alert").filter({ hasText: "Fixture notification needs attention" }).waitFor({ timeout: 4000 });
    await selectPagingHistory(page, "history-39");
    checks.push("notification warnings remain visible when opening message-only history");

    run.phase = "clear a cleanup warning only after process verification";
    await selectPagingHistory(page, "history-35");
    const cleanupNotice = page.getByRole("alert").filter({ hasText: "Fixture cleanup needs attention" });
    await cleanupNotice.waitFor({ timeout: 4000 });
    const cleanupRound = daemon.engine.get("history-35");
    daemon.engine.record(cleanupRound, "processes.terminated", { verified: true, failures: [] });
    await cleanupNotice.waitFor({ state: "hidden", timeout: 4000 });
    await selectPagingHistory(page, "history-39");
    checks.push("historical cleanup diagnostics remain visible until the terminal result is verified");

    run.phase = "refresh the unselected collaboration after review invalidation";
    const backgroundRound = daemon.engine.get("history-36");
    daemon.engine.record(backgroundRound, "review.requested", { reviewer: "user" });
    const backgroundOption = page
      .getByLabel("选择合作")
      .locator('option[value="history-36"]');
    await backgroundOption
      .filter({ hasText: "待验收" })
      .waitFor({ state: "attached", timeout: 4000 });
    daemon.engine.invalidateReview(backgroundRound, "new_artifact", "active");
    assert.equal(backgroundRound.state, "active");
    await backgroundOption
      .filter({ hasText: "进行中" })
      .waitFor({ state: "attached", timeout: 4000 });
    assert.equal(await page.getByLabel("选择合作").inputValue(), "history-39");
    checks.push("an invalidated review updates the unselected collaboration in the history picker");
  }

  async function verifyProgressAndBudget() {
    run.phase = "keep completed tasks independent of progress diagnostics";
    await selectPagingHistory(page, "history-33");
    /** @param {string} text */
    const progress = (text) =>
      page.getByRole("button", { name: "查看 Codex 动态" })
        .and(page.getByTitle(new RegExp(text)));
    await progress("Fixture previous progress").waitFor({ timeout: 4000 });
    const progressRound = daemon.engine.get("history-33");
    const reviewAvailable = page.getByRole("button", { name: "提交整轮验收", exact: true });
    await reviewAvailable.waitFor();
    daemon.engine.record(
      progressRound,
      "task.observed",
      { state: "failed", error: "Fixture task diagnostic" },
      { agent: "codex", task_id: "task-33" },
    );
    daemon.engine.record(
      progressRound,
      "agent.progress",
      { text: "Fixture current progress", self_reported: true },
      { agent: "codex", task_id: "task-33" },
    );
    await progress("Fixture current progress").waitFor({ timeout: 4000 });
    assert.equal(await reviewAvailable.isVisible(), true);

    await verifySummaryRefresh();

    run.phase = "restore the latest participant progress on return to history";
    await selectPagingHistory(page, "history-39");
    await selectPagingHistory(page, "history-33");
    await progress("Fixture current progress").waitFor({ timeout: 4000 });
    await selectPagingHistory(page, "history-39");
    checks.push("the latest participant progress survives history selection and live updates");
    checks.push("a task diagnostic does not override the completed state during live navigation");

    run.phase = "display zero usage when other token readings are unavailable";
    await selectPagingHistory(page, "history-32");
    assert.equal(await page.locator(".usage").textContent(), "已报 0 tokens");
    assert.match(await page.locator(".usage").getAttribute("title") ?? "", /未报告用量/);
    await selectPagingHistory(page, "history-39");
    checks.push("history displays zero reported tokens when other usage was unavailable");

    run.phase = "clear the admission warning after a budget increase";
    await selectPagingHistory(page, "history-33");
    await progress("Fixture current progress").waitFor({ timeout: 4000 });
    const budgetRound = daemon.engine.get("history-33");
    const maxTokens = budgetRound.budget?.max_tokens;
    assert.ok(typeof maxTokens === "number" && Number.isSafeInteger(maxTokens) && maxTokens > 0,
      "the admission check needs a finite token limit");
    daemon.engine.record(budgetRound, "usage.recorded", { tokens: maxTokens });
    assert.throws(
      () => daemon.engine.send({
        collab_id: budgetRound.id,
        to: "codex",
        body: "This fixture must not be admitted above the budget",
      }),
      /BUDGET_EXCEEDED/,
    );
    const budgetWarning = page.getByText(/本轮预算已耗尽/);
    await budgetWarning.waitFor({ timeout: 4000 });
    const budgetResult = daemon.engine.planBudget({
      collab_id: budgetRound.id,
      reason: "Restore admission after the fixture limit",
      budget: { max_tokens: maxTokens + 1 },
    });
    assert.equal(budgetResult.exhausted, null);
    await budgetWarning.waitFor({ state: "hidden", timeout: 4000 });
    await selectPagingHistory(page, "history-39");
    await selectPagingHistory(page, "history-33");
    await progress("Fixture current progress").waitFor({ timeout: 4000 });
    assert.equal(await budgetWarning.isVisible(), false);
    await selectPagingHistory(page, "history-39");
    checks.push("raising the budget clears the admission warning live and on return to history");

    async function verifySummaryRefresh() {
      run.phase = "refresh delivery and completion summaries from their source collections";
      const files = /** @type {const} */ ([
        "first-delivery.txt",
        "second-delivery.txt",
        "third-delivery.txt",
        "fourth-delivery.txt",
      ]);
      /** @param {string} name @param {string} contents */
      function deliverFile(name, contents) {
        return daemon.engine.deliver({
          collab_id: progressRound.id,
          task_id: "task-33",
          path: writeDelivery(name, contents),
          summary: contents,
        });
      }
      for (const name of files) await deliverFile(name, name);
      const latestVersion = await deliverFile(files[0], "Recent replacement");
      const fileRows = page.locator(".artifact-list .artifact-row");
      const recentFiles = fileRows.locator("b");
      await fileRows.filter({ hasText: "Recent replacement" }).waitFor({ timeout: 4000 });
      assert.deepEqual(await recentFiles.allTextContents(), [files[0], files[3], files[2]]);

      await withSummaryCounts(page, { task: "task-33", artifact: latestVersion.path }, async readCounts => {
        const settings = page.getByRole("button", { name: "设置", exact: true });
        await settings.click();
        await page.locator("#display-settings").waitFor({ timeout: 4000 });
        await settings.click();
        await page.locator("#display-settings").waitFor({ state: "hidden", timeout: 4000 });
        assert.deepEqual(await readCounts(), {
          tasks: 0,
          artifacts: 0,
        });
        assert.deepEqual(await recentFiles.allTextContents(), [files[0], files[3], files[2]]);
        daemon.engine.record(progressRound, "task.running", {}, { task_id: "task-33", agent: "codex" });
        await reviewAvailable.waitFor({ state: "hidden", timeout: 4000 });
        daemon.engine.record(progressRound, "task.completed", {}, { task_id: "task-33", agent: "codex" });
        await reviewAvailable.waitFor({ timeout: 4000 });
        const scans = await readCounts();
        assert.ok(scans.tasks > 0, "a changed task map must refresh completion status");
        assert.equal(scans.artifacts, 0);

        await deliverFile(files[1], "Second replacement");
        await fileRows.filter({ hasText: "Second replacement" }).waitFor({ timeout: 4000 });
        assert.deepEqual(await recentFiles.allTextContents(), [files[1], files[0], files[3]]);
        const afterDelivery = await readCounts();
        assert.ok(afterDelivery.artifacts > 0, "a changed artifact list must refresh recent files");
        assert.equal(afterDelivery.tasks, scans.tasks);
      });
      checks.push("delivery and completion summaries refresh only when their source collections change");
    }
  }
}
