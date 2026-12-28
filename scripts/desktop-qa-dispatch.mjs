import assert from "node:assert/strict";
import { withFixtureCall } from "./desktop-qa-fixture.mjs";

// A failed turn already has a task. Retrying it must preserve that link,
// unlike resending a dispatch whose admission has not been acknowledged.
/**
 * @param {import("playwright").Page} page
 * @param {Pick<import("./desktop-qa-target.mjs").FixtureDaemon["engine"], "get" | "snapshot">} engine
 * @param {string} home
 * @param {import("./desktop-qa-report.mjs").DesktopQaProgress} run
 * @param {() => void} failNextPrompt
 */
export async function verifyFirstRecipientRetry(page, engine, home, run, failNextPrompt) {
  const { checks } = run;
  const goal = "Review the first recipient";
  run.phase = "detect missing participants and block empty goals";
  await page.getByRole("button", { name: "新合作" }).click();
  await page.locator(".option-availability").first().waitFor();
  const missing = page.locator(
    '.agent-option.agent-cursor[data-cli-missing="true"]',
  );
  await missing
    .locator('.avatar-bubble[data-glyph="missing-cli"] text')
    .waitFor();
  if (!(await missing.getByRole("checkbox").isDisabled()))
    throw new Error("A known missing CLI can still be selected");
  if (
    (await missing
      .locator(".avatar-art")
      .evaluate((el) => getComputedStyle(el).filter)) !== "grayscale(1)"
  )
    throw new Error("Missing CLI art is not grayscale");
  const submit = page.getByRole("button", { name: "创建并发送目标" });
  if (!(await submit.isDisabled())) throw new Error("Live empty goal submits");
  await page.getByLabel("本轮目标").fill("   ");
  if (!(await submit.isDisabled()))
    throw new Error("Live whitespace-only goal submits");
  await page.getByLabel("本轮目标").fill(goal);
  await page.getByLabel("项目目录").fill(home);
  await page.waitForFunction(() => {
    const submit = document.querySelector('.create-dialog button[type="submit"]');
    return submit instanceof HTMLButtonElement && !submit.disabled;
  });
  checks.push(
    "participant options show existing CLI detection and goal validation gates submission",
  );
  run.phase = "retry a failed first recipient without changing its task";
  failNextPrompt();
  await page.getByLabel("本轮目标").press("Control+Enter");
  await page.getByLabel("选择合作")
    .locator("option:checked")
    .filter({ hasText: goal })
    .waitFor({ state: "attached" });
  await page.getByRole("button", { name: "调整模型后重试" }).click();
  const selectedAgent = page.getByLabel("接收任务的 agent");
  const previousGoal = page.getByLabel("任务说明");
  if (
    (await selectedAgent.inputValue()) !== "codex" ||
    !(await selectedAgent.isDisabled()) ||
    (await previousGoal.isEditable()) ||
    !(await previousGoal.inputValue()).includes(goal)
  )
    throw new Error("Retry lost its locked recipient or original prompt");
  const draft = engine.snapshot().collaborations.find(
    (item) => item.title === goal,
  );
  assert.ok(draft && "tasks" in draft, "The retry scenario requires a loaded collaboration");
  const failed = Object.values(draft.tasks).find((task) => task.state === "failed");
  if (draft.coordinator !== "codex" || !failed)
    throw new Error("New collaboration did not dispatch to its first recipient");
  await previousGoal.press("Control+Enter");
  await page.getByRole("button", { name: "提交整轮验收" }).waitFor();
  /** @param {import("../src/projection").Task} task */
  const retried = (task) => task.retry_of === failed.id && task.state === "completed";
  if (Object.values(draft.tasks).some(retried))
    throw new Error("Retry mutated the pre-dispatch snapshot");
  if (!Object.values(engine.get(draft.id).tasks).some(retried))
    throw new Error("Retry did not complete with the original failed task reference");
  checks.push(
    "new and retry dialogs dispatch with Ctrl+Enter and preserve the first recipient and retry linkage",
  );
}

// Reject before admission or lose the reply after it. In both cases compare
// the requests seen by the bridge with tasks committed to the same round.
/**
 * @param {import("playwright").Page} page
 * @param {Pick<import("./desktop-qa-target.mjs").FixtureDaemon["engine"], "get" | "send" | "snapshot">} engine
 * @param {string} home
 * @param {import("./desktop-qa-report.mjs").DesktopQaProgress} run
 */
export async function verifyDispatchRecovery(page, engine, home, run) {
  const { checks } = run;
  run.phase = "retry the first dispatch after rejection";
  const checkpointGoal = "Keep the first admission in one collaboration";
  /** @typedef {Parameters<typeof engine.send>[0]} Dispatch */
  /** @type {Dispatch[]} */
  const dispatches = [];
  await withFixtureCall(engine, "send", (params, proceed) => {
    if (!params.body.includes(checkpointGoal)) return proceed();
    dispatches.push(structuredClone(params));
    if (dispatches.length === 1) throw new Error("Fixture rejected first dispatch");
    const receipt = proceed();
    if (dispatches.length === 2) throw new Error("Fixture lost dispatch receipt");
    return receipt;
  }, async () => {
    await page.getByRole("button", { name: "新合作" }).click();
    await page.getByLabel("项目目录").fill(home);
    await page.getByLabel("本轮目标").fill(checkpointGoal);
    const dispatch = page.locator('.create-dialog button[type="submit"]');
    await dispatch.evaluate((button) => {
      if (!(button instanceof HTMLButtonElement) || !button.form)
        throw new Error("The first dispatch button is detached from its form");
      button.form.requestSubmit(button);
      button.form.requestSubmit(button);
    });
    await page.getByRole("alert").filter({ hasText: "Fixture rejected first dispatch" }).waitFor();
    await page.getByRole("status").filter({ hasText: "合作已创建" }).waitFor();
    if (await page.getByLabel("本轮目标").isEditable())
      throw new Error("A confirmed first dispatch still permits editing its goal");
    run.phase = "recover the first dispatch after a lost receipt";
    await page.getByLabel("本轮目标").press("Control+Enter");
    await page.getByRole("alert").filter({ hasText: "Fixture lost dispatch receipt" }).waitFor();
    await dispatch.click();
    await dispatch.waitFor({ state: "hidden" });
  });
  const started = engine.snapshot().collaborations.filter(
    (collaboration) => collaboration.goal === checkpointGoal,
  );
  if (started.length !== 1)
    throw new Error(`First dispatch recovery created ${started.length} collaborations`);
  const [first] = started;
  assert.ok(first && "tasks" in first, "The recovered collaboration needs its task table");
  const tasks = Object.values(first.tasks);
  if (tasks.length !== 1 || tasks[0]?.to !== "codex")
    throw new Error("First dispatch recovery did not retain one task for the coordinator");
  const initial = dispatches[0];
  if (
    dispatches.length !== 3 ||
    !initial?.id ||
    initial.collab_id !== first.id ||
    initial.epoch !== first.epoch ||
    initial.to !== first.coordinator
  )
    throw new Error("First dispatch recovery changed its collaboration or request");
  for (const request of dispatches) assert.deepEqual(request, initial, "First dispatch recovery changed its request");
  checks.push("first dispatch recovery reuses one collaboration and one admitted task");

  run.phase = "recover an unchanged follow-up after a lost receipt";
  const followupBody = "Retry the same follow-up after a lost receipt";
  const editable = "Edit a rejected follow-up";
  const revised = editable + " before resubmitting";
  /** @type {Dispatch[]} */
  const followupDispatches = [];
  /** @type {Dispatch[]} */
  const edits = [];
  await withFixtureCall(engine, "send", (params, proceed) => {
    if (params.body === editable || params.body === revised) {
      edits.push(structuredClone(params));
      if (params.body === editable) throw new Error("Fixture rejected editable follow-up");
    }
    if (params.body !== followupBody) return proceed();
    followupDispatches.push(structuredClone(params));
    const receipt = proceed();
    if (followupDispatches.length === 1) throw new Error("Fixture lost follow-up receipt");
    return receipt;
  }, async () => {
    const openFollowup = async (body = followupBody) => {
      await page.getByRole("button", { name: "追加任务" }).click();
      const goal = page.getByLabel("任务说明");
      await goal.fill(body);
      await goal.press("Control+Enter");
    };
    const dispatch = page.getByRole("button", { name: "派发任务", exact: true });
    await openFollowup();
    await page.getByRole("alert").filter({ hasText: "Fixture lost follow-up receipt" }).waitFor();
    await dispatch.click();
    await dispatch.waitFor({ state: "hidden" });
    assert.equal(Object.values(engine.get(first.id).tasks).filter((task) => task.body === followupBody).length, 1);
    const [original, retry] = followupDispatches;
    assert.ok(original?.id);
    assert.equal(followupDispatches.length, 2);
    assert.deepEqual(retry, original, "A lost follow-up receipt must preserve the entire request");
    run.phase = "admit an identical follow-up as a new request";
    await openFollowup();
    await dispatch.waitFor({ state: "hidden" });
    assert.equal(followupDispatches.length, 3);
    const fresh = followupDispatches[2];
    assert.ok(fresh?.id);
    assert.notEqual(fresh.id, original.id);
    assert.equal(Object.values(engine.get(first.id).tasks).filter((task) => task.body === followupBody).length, 2);
    run.phase = "admit only the revised follow-up after rejection";
    await openFollowup(editable);
    await page.getByRole("alert").filter({ hasText: "Fixture rejected editable follow-up" }).waitFor();
    await page.getByLabel("任务说明").fill(revised);
    await dispatch.click();
    await dispatch.waitFor({ state: "hidden" });
    assert.equal(edits.length, 2);
    const [beforeEdit, afterEdit] = edits;
    assert.ok(beforeEdit?.id && afterEdit?.id);
    assert.notEqual(beforeEdit.id, afterEdit.id);
    assert.equal(beforeEdit.body, editable);
    assert.equal(beforeEdit.collab_id, first.id);
    assert.equal(beforeEdit.epoch, first.epoch);
    assert.deepEqual(afterEdit, { ...beforeEdit, id: afterEdit.id, body: revised });
    const admitted = Object.values(engine.get(first.id).tasks)
      .filter(task => task.body === editable || task.body === revised)
      .map(({ body, to }) => ({ body, to }));
    assert.deepEqual(admitted, [{ body: revised, to: beforeEdit.to }],
      "Only the revised follow-up may be admitted, once and for the original recipient");
  });
  checks.push("an unchanged follow-up reuses its request after a lost receipt, and new or edited drafts use fresh identities");
}
