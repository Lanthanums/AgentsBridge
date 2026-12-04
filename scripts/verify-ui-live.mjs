import { chromium } from "playwright";
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as setTimer } from "node:timers/promises";
import { projectRoot } from "../src/bridge/discover.mjs";
import {
  loadDesktopQaAcpAdapter,
  loadDesktopQaBridgeModule,
  resolveDesktopQaTarget,
  verifyDesktopQaBridge,
  verifyDesktopQaRenderer,
  verifyDesktopQaRuntime,
} from "./desktop-qa-target.mjs";
import {
  desktopVersionsFromCdp,
  readDesktopDebugEndpoint,
  readDesktopDebugOwner,
  verifyDesktopDebugOwner,
} from "./desktop-qa-cdp.mjs";
import { closeDesktopQaResources, completeDesktopQaReport, recordDesktopQaFailure } from "./desktop-qa-report.mjs";
const target = resolveDesktopQaTarget({ outputName: "ui-live", requireTargetLauncher: true });
const root = target.output;
mkdirSync(root, { recursive: true });
const reportPath = join(root, "report.json");
const launches = [];
const home = mkdtempSync(join(root, "run-"));
const report = { ok: false, ...target.report, home, launches, checks: [], rendererErrors: [] };
writeFileSync(reportPath, JSON.stringify(report, null, 2));
const desktopLifetime = new AbortController();
let serial = 0;
let rejectNextPrompt = false;
let launcher;
const launchRequests = [];
const children = [];
let d, killTree, browser, attachedChild, failure;
async function startFixture() {
  process.env.AGENTSBRIDGE_HOME = home;
  process.env.MESH_CODEX_EXE = process.execPath;
  process.env.MESH_CURSOR_EXE = join(home, "missing-cursor.exe");
  delete process.env.AGENTSBRIDGE_NO_UI;
  process.env.AGENTSBRIDGE_UI_DEBUG_PORT = "0";
  const { startDaemon } = await loadDesktopQaBridgeModule(target, "daemon.mjs");
  const { uiLauncher } = await loadDesktopQaBridgeModule(target, "ui-launcher.mjs");
  ({ killTree } = await loadDesktopQaBridgeModule(target, "process.mjs"));
  const AcpAdapter = await loadDesktopQaAcpAdapter(target);
  d = await startDaemon({
    home,
    engineOptions: {
      ui(collaboration) {
        if (desktopLifetime.signal.aborted) return;
        const result = launcher(collaboration);
        launchRequests.push({ collaborationId: collaboration.id, result });
        return result;
      },
      factory: (kind) => {
        const id = ++serial;
        const a = new AcpAdapter(kind, {
          command: process.execPath,
          args: [join(projectRoot, "tests/fixtures/fake-cli.mjs")],
          available: true,
        });
        const start = a.start.bind(a);
        a.start = (opts) =>
          start({
            ...opts,
            env: {
              ...opts.env,
              FAKE_MODE: kind === "codex" ? "normal" : "freeze_tree",
              FAKE_RESULT_TEXT: `FAKE_RESULT\n${"x".repeat(2050)}\n尾部验证`,
              FAKE_PID_FILE: join(home, `child-${id}.pid`),
            },
          });
        const send = a.send.bind(a);
        a.send = async (prompt) => {
          if (rejectNextPrompt) {
            rejectNextPrompt = false;
            throw new Error("One-time fixture turn failure");
          }
          return send(prompt);
        };
        return a;
      },
    },
  });
  launcher = uiLauncher(d.journal, {
    root: target.appPath,
    executablePath: target.executablePath,
    lifetime: desktopLifetime.signal,
    onSpawn(child, collaborationId) {
      const observed = {
        collaboration_id: collaborationId,
        spawned_pid: child.pid,
        runtime_executable: child.spawnfile,
      };
      launches.push(observed);
      child.once("exit", (code, signal) => {
        observed.exit_code = code;
        observed.exit_signal = signal;
      });
      children.push({ child, observed });
    },
  });
}

const { checks, rendererErrors } = report;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function attach(collaboration) {
  const request = launchRequests.findLast(({ collaborationId }) => collaborationId === collaboration.id);
  assert.ok(request, "The bridge did not request the expected desktop");
  await request.result;
  const launch = children.at(-1);
  assert.equal(launch?.observed.collaboration_id, collaboration.id, "The fixture did not launch the expected collaboration");
  const { child, observed } = launch;
  assert.ok(child.exitCode === null && child.signalCode === null, "The fixture browser already exited");
  observed.launch_request_completed = true;
  const endpoint = await readDesktopDebugEndpoint(child.pid).catch((error) => {
    throw new Error(`DevTools discovery failed for desktop PID ${child.pid}: ${error.message}`, { cause: error });
  });
  verifyDesktopDebugOwner(await readDesktopDebugOwner(endpoint), child.pid, observed);
  assert.ok(child.exitCode === null && child.signalCode === null, "The fixture browser already exited");
  browser = await chromium.connectOverCDP(endpoint, { timeout: 5000 });
  attachedChild = child;
  const session = await browser.newBrowserCDPSession();
  const { userAgent } = await session.send("Browser.getVersion");
  verifyDesktopQaRuntime(target, { ...desktopVersionsFromCdp(userAgent), executable: child.spawnfile }, observed);
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? await context.waitForEvent("page", { timeout: 10000 });
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => rendererErrors.push(error.message));
  await verifyDesktopQaRenderer(target, page, observed);
  await page.waitForFunction(async (id) => (await window.bridge.snapshot()).collaboration?.id === id, collaboration.id);
  return page;
}

async function closeUi(page) {
  await Promise.all([
    once(browser, "disconnected", { signal: AbortSignal.timeout(10000) }),
    waitForDesktopExit(attachedChild),
    page.getByLabel("关闭便签窗口").click(),
  ]);
  browser = null;
  attachedChild = null;
}

async function waitForDesktopExit(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("The desktop fixture did not exit")), 10000);
  try {
    await once(child, "exit", { signal: deadline.signal });
  } finally {
    clearTimeout(timer);
  }
}
try {
  await startFixture();
  await verifyDesktopQaBridge(target, d.descriptor, report);
  const createdAt = Date.now();
  const c = d.engine.create({
    cwd: home,
    title: "真实控制链验收",
    goal: "Test UI stop with offline subprocesses",
    participants: ["dsh"],
  });
  let page = await attach(c);
  await page
    .locator(".collaboration-title")
    .filter({ hasText: "真实控制链验收" })
    .waitFor();
  await page.getByRole("button", { name: "查看 DSH 动态" }).waitFor();
  const createToCanvasMs = Date.now() - createdAt;
  if (Object.keys(c.tasks).length !== 0)
    throw new Error("Unexpected task before initial canvas");
  checks.push("bridge launches the canvas on create, before dispatch");
  const sentAt = Date.now();
  const body =
    "冻结测试用于验证连线上的纸飞机，以及悬停和键盘均可查看的消息正文。";
  const task = d.engine.send({
    collab_id: c.id,
    from: "kimi",
    to: "dsh",
    body,
  });
  await page.getByRole("button", { name: "Kimi 到 DSH 请求" }).waitFor();
  const sendToArrowMs = Date.now() - sentAt;
  await page.getByRole("button", { name: "查看 Kimi 动态" }).waitFor();
  const arrow = page.locator(".connections .graph-edge > path.request");
  if (
    (await arrow.getAttribute("marker-end")) !== "url(#arrow-request)" ||
    d.engine.check(task.task_id).state !== "running"
  )
    throw new Error("Request arrow was missing before first CLI reply");
  await page.screenshot({ path: join(root, "before-reply.png") });
  checks.push(
    "external sender and request arrow appear while CLI is still running",
  );
  const chip = page.getByRole("button", { name: "Kimi 到 DSH 请求" });
  const previewOpacity = (opacity, timeout) =>
    page.waitForFunction(
      (value) => {
        const el = document.querySelector(
          '.message-chip[aria-label="Kimi 到 DSH 请求"] .chip-preview',
        );
        return el && Number(getComputedStyle(el).opacity) === value;
      },
      opacity,
      { timeout },
    );
  await chip
    .locator('.chip-symbol svg path[d="m22 2-7 20-4-9-9-4Z"]')
    .waitFor();
  if (await page.locator(".connections circle").count())
    throw new Error("Message signal circles are still rendered on the graph");
  await page.mouse.move(5, 5);
  await previewOpacity(0);
  await page.waitForFunction(
    () =>
      document
        .querySelector('.message-chip[aria-label="Kimi 到 DSH 请求"]')
        .getBoundingClientRect().width <= 28.5,
  );
  await page.screenshot({ path: join(root, "bubble-collapsed.png") });
  await chip.hover();
  await previewOpacity(1);
  const preview = await chip.locator(".chip-preview").evaluate((text) => ({
    nowrap: getComputedStyle(text).whiteSpace === "nowrap",
    ellipsis: getComputedStyle(text).textOverflow === "ellipsis",
    width: text.getBoundingClientRect().width,
    animated: getComputedStyle(text).transitionProperty.includes("opacity"),
  }));
  if (
    !preview.nowrap ||
    !preview.ellipsis ||
    preview.width > 178.5 ||
    !preview.animated
  )
    throw new Error(
      `Invalid one-line animated preview: ${JSON.stringify(preview)}`,
    );
  await chip.click({ button: "right" });
  if ((await chip.getAttribute("aria-expanded")) !== "false")
    throw new Error("Right click expanded the bubble");
  await page.screenshot({ path: join(root, "bubble-hover.png") });
  await page.mouse.move(5, 5);
  await previewOpacity(0);
  await chip.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await previewOpacity(1);
  if ((await chip.getAttribute("aria-expanded")) !== "false")
    throw new Error("Focus expanded the bubble");
  checks.push(
    "request uses a paper-plane icon and exposes a capped hover or focus preview without opening on right click",
  );
  const filePath = join(home, "early-delivery.txt");
  writeFileSync(filePath, "Approve just this file");
  await d.engine.deliver({ collab_id: c.id, task_id: task.task_id, path: filePath });
  try {
    await page
      .getByRole("button", { name: /early-delivery\.txt/ })
      .click({ timeout: 5000 });
  } catch (error) {
    await page.screenshot({ path: join(root, "failure.png") });
    writeFileSync(
      join(root, "failure.json"),
      JSON.stringify(
        {
          text: await page.locator("body").innerText(),
          errors: await page.locator('[role="alert"]').allTextContents(),
          tail: d.journal.events(Math.max(0, d.journal.lastSeq - 8)),
        },
        null,
        2,
      ),
    );
    throw error;
  }
  await page.getByRole("button", { name: "验收此文件" }).click();
  await page.getByText("此版本已验收", { exact: true }).waitFor();
  if (
    c.state !== "active" ||
    d.engine.check(task.task_id).state !== "running" ||
    (await page.getByRole("button", { name: "提交整轮验收" }).count())
  )
    throw new Error("File acceptance changed collaboration or task state");
  await page.getByLabel("关闭详情").click();
  checks.push(
    "accepting a file leaves running work and the collaboration active",
  );
  const pidDeadline = Date.now() + 10000;
  while (!existsSync(join(home, "child-1.pid")) && Date.now() < pidDeadline)
    await sleep(20);
  const grandchild = Number(readFileSync(join(home, "child-1.pid"), "utf8"));
  process.kill(grandchild, 0);
  await page.getByLabel("停止合作", { exact: true }).click();
  await page.getByRole("button", { name: "确认停止", exact: true }).click();
  await page.locator(".state").filter({ hasText: "已停止" }).waitFor();
  if (c.state !== "stopped") throw new Error("UI did not call bridge stop");
  const stopDeadline = Date.now() + 10000;
  while (!c.processes?.verified && Date.now() < stopDeadline) await sleep(20);
  if (!c.processes?.verified)
    throw new Error("Bridge did not verify process cleanup");
  let gone = false;
  try {
    process.kill(grandchild, 0);
  } catch {
    gone = true;
  }
  if (!gone) throw new Error("Detached CLI descendant survived UI stop");
  checks.push("UI control directly stops bridge and detached process tree");
  await page.screenshot({ path: join(root, "live-stop.png") });
  const n = d.engine.create({
    cwd: home,
    title: "用户关闭抑制验收",
    goal: "Dismiss UI without stopping task",
  });
  const picker = page.getByLabel("选择合作");
  await page.waitForFunction(
    (id) =>
      document.querySelector('select[aria-label="选择合作"]')?.value === id,
    n.id,
  );
  await picker.selectOption(c.id);
  try {
    await page
      .getByRole("button", { name: "查看 DSH 动态" })
      .waitFor({ timeout: 5000 });
  } catch (error) {
    writeFileSync(
      join(root, "history-failure.json"),
      JSON.stringify(
        {
          rendererErrors,
          text: await page.locator("body").innerText(),
          snapshot: await page.evaluate(() => window.bridge.snapshot()),
        },
        null,
        2,
      ),
    );
    throw error;
  }
  await picker.selectOption(n.id);
  checks.push(
    "an open window automatically selects the new collaboration and keeps history accessible",
  );
  d.engine.send({ collab_id: n.id, to: "kimi", body: "freeze" });
  await page.getByRole("button", { name: "用户 到 Kimi 请求" }).waitFor();
  await closeUi(page);
  if (
    !d.journal
      .events(0, undefined, 5000)
      .some((e) => e.collab_id === n.id && e.type === "ui.closed")
  )
    throw new Error("UI close not persisted");
  const launchesBeforeSend = children.length;
  d.engine.send({ collab_id: n.id, to: "dsh", body: "additional message" });
  await sleep(1800);
  assert.equal(children.length, launchesBeforeSend, "Dismissed collaboration launched another process");
  checks.push("closing UI suppresses automatic relaunch in same collaboration");
  await d.engine.stop(n.id);
  const next = d.engine.create({
    cwd: home,
    title: "新合作可重新拉起",
    goal: "A new collaboration can open UI",
  });
  page = await attach(next);
  await page.waitForFunction(
    (id) =>
      document.querySelector('select[aria-label="选择合作"]')?.value === id,
    next.id,
  );
  checks.push("new collaboration can launch UI after dismissal");
  d.engine.send({
    collab_id: next.id,
    from: "kimi",
    to: "codex",
    body: "reply",
  });
  const resultChip = page.getByRole("button", { name: "Codex 到 Kimi 结果" });
  await resultChip
    .locator('.chip-symbol svg path[d="m5 12 4 4L19 6"]')
    .waitFor();
  await resultChip.click();
  const panel = page.getByRole("region", { name: "消息正文" });
  await panel.getByText(/尾部验证/).waitFor();
  await page.waitForFunction(
    () =>
      getComputedStyle(
        document.querySelector('.message-popover[data-open="true"]'),
      ).opacity === "1",
  );
  await page.screenshot({ path: join(root, "bubble-expanded.png") });
  await panel.getByRole("button", { name: "收起消息正文" }).click();
  await panel.waitFor({ state: "hidden" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await resultChip.click();
  await panel.waitFor();
  if (
    await panel.evaluate((el) =>
      el
        .getAnimations()
        .some((animation) =>
          animation.effect
            .getKeyframes()
            .some((keyframe) => keyframe.transform),
        ),
    )
  )
    throw new Error("Message popover moves with reduced motion enabled");
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  checks.push(
    "left click opens the full message with an animated popover that respects reduced motion",
  );
  if (
    (await page
      .locator(".connections .graph-edge > path.receipt")
      .getAttribute("marker-end")) !== "url(#arrow-receipt)"
  )
    throw new Error("Result arrow was missing after CLI reply");
  await page.getByRole("button", { name: "查看 Kimi 动态" }).click();
  await page
    .getByLabel("固定详情面板")
    .getByText(/FAKE_RESULT/)
    .waitFor();
  checks.push("result arrow and external sender history remain accessible");
  await page.getByLabel("关闭详情").click();
  await page.getByRole("button", { name: "消息记录" }).click();
  const resultRow = page
    .locator(".timeline-entry")
    .filter({ hasText: "FAKE_RESULT" })
    .first();
  await resultRow.locator("summary").click();
  await resultRow.locator("pre").filter({ hasText: "尾部验证" }).waitFor();
  if (!(await resultRow.getByRole("button", { name: "复制原文" }).isEnabled()))
    throw new Error("Complete timeline message could not be copied");
  await page.getByLabel("关闭详情").click();
  checks.push("timeline resolves the full message ref before allowing copy");
  await page.getByRole("button", { name: "提交整轮验收" }).click();
  await page.getByRole("button", { name: "整轮验收通过" }).waitFor();
  const confirmation = page
    .locator('.canvas .agent-avatar[data-avatar-state="confirm"]')
    .first();
  await confirmation.locator('[data-glyph="notice"]').waitFor();
  await page.getByRole("button", { name: "追加任务" }).click();
  await page.getByLabel("接收任务的 agent").selectOption("codex");
  await page.getByLabel("任务说明").fill("Recheck the text-only result");
  await page.getByLabel("任务说明").press("Control+Enter");
  await page.getByRole("button", { name: "提交整轮验收" }).waitFor();
  if (
    !Object.values(next.tasks).some(
      (t) => t.body === "Recheck the text-only result",
    )
  )
    throw new Error("Follow-up task did not reach the same collaboration");
  checks.push(
    "adding work from the UI invalidates the pending review and reuses the collaboration",
  );
  await page.getByRole("button", { name: "提交整轮验收" }).click();
  await page.getByRole("button", { name: "整轮验收通过" }).click();
  await page.locator(".state").filter({ hasText: "已完成" }).waitFor();
  if (next.state !== "done" || next.artifacts.length)
    throw new Error("Text-only collaboration did not finish");
  checks.push("a text-only collaboration can be submitted and accepted");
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
  await page.getByLabel("本轮目标").fill("Review the first recipient");
  await page.getByLabel("项目目录").fill(home);
  await page.waitForFunction(
    () =>
      !document.querySelector('.create-dialog button[type="submit"]').disabled,
  );
  checks.push(
    "participant cards show existing CLI detection and goal validation gates submission",
  );
  rejectNextPrompt = true;
  await page.getByLabel("本轮目标").press("Control+Enter");
  await page.getByLabel("选择合作")
    .locator("option:checked")
    .filter({ hasText: "Review the first recipient" })
    .waitFor({ state: "attached" });
  await page.getByRole("button", { name: "调整模型后重试" }).click();
  const selectedAgent = page.getByLabel("接收任务的 agent");
  const previousGoal = page.getByLabel("任务说明");
  if (
    (await selectedAgent.inputValue()) !== "codex" ||
    !(await selectedAgent.isDisabled()) ||
    (await previousGoal.isEditable()) ||
    !(await previousGoal.inputValue()).includes("Review the first recipient")
  )
    throw new Error("Retry lost its locked recipient or original prompt");
  const draft = d.engine.snapshot().collaborations.find(
    (item) => item.title === "Review the first recipient",
  );
  const failed = Object.values(draft.tasks).find((task) => task.state === "failed");
  if (draft.coordinator !== "codex" || !failed)
    throw new Error("New collaboration did not dispatch to its first recipient");
  await previousGoal.press("Control+Enter");
  await page.getByRole("button", { name: "提交整轮验收" }).waitFor();
  if (!Object.values(draft.tasks).some(
    (task) => task.retry_of === failed.id && task.state === "completed",
  ))
    throw new Error("Retry did not complete with the original failed task reference");
  checks.push(
    "new and retry dialogs dispatch with Ctrl+Enter and preserve the first recipient and retry linkage",
  );
  const checkpointGoal = "Keep the first admission in one collaboration";
  const dispatches = [];
  const send = d.engine.send.bind(d.engine);
  d.engine.send = (params) => {
    if (!params.body.includes(checkpointGoal)) return send(params);
    dispatches.push(params);
    if (dispatches.length === 1) throw new Error("Fixture rejected first dispatch");
    const receipt = send(params);
    if (dispatches.length === 2) throw new Error("Fixture lost dispatch receipt");
    return receipt;
  };
  try {
    await page.getByRole("button", { name: "新合作" }).click();
    await page.getByLabel("项目目录").fill(home);
    await page.getByLabel("本轮目标").fill(checkpointGoal);
    const dispatch = page.locator('.create-dialog button[type="submit"]');
    await dispatch.evaluate((button) => {
      button.form.requestSubmit(button);
      button.form.requestSubmit(button);
    });
    await page.getByRole("alert").filter({ hasText: "Fixture rejected first dispatch" }).waitFor();
    await page.getByRole("status").filter({ hasText: "合作已创建" }).waitFor();
    if (await page.getByLabel("本轮目标").isEditable())
      throw new Error("A confirmed first dispatch still permits editing its goal");
    await page.getByLabel("本轮目标").press("Control+Enter");
    await page.getByRole("alert").filter({ hasText: "Fixture lost dispatch receipt" }).waitFor();
    await dispatch.click();
    await dispatch.waitFor({ state: "hidden" });
  } finally {
    d.engine.send = send;
  }
  const started = d.engine.snapshot().collaborations.filter(
    (collaboration) => collaboration.goal === checkpointGoal,
  );
  if (started.length !== 1)
    throw new Error(`First dispatch recovery created ${started.length} collaborations`);
  const first = started[0];
  const tasks = Object.values(first.tasks);
  if (tasks.length !== 1 || tasks[0].to !== "codex")
    throw new Error("First dispatch recovery did not retain one task for the coordinator");
  const initial = dispatches[0];
  if (
    dispatches.length !== 3 ||
    !initial.id ||
    initial.collab_id !== first.id ||
    initial.epoch !== first.epoch ||
    initial.to !== first.coordinator ||
    dispatches.some((request) =>
      Object.keys(initial).some((key) => request[key] !== initial[key])
    )
  )
    throw new Error("First dispatch recovery changed its collaboration or request");
  checks.push("first dispatch recovery reuses one collaboration and one admitted task");

  const followupBody = "Retry the same follow-up after a lost receipt";
  const editable = "Edit a rejected follow-up";
  const revised = editable + " before resubmitting";
  const followupDispatches = [];
  const edits = [];
  d.engine.send = (params) => {
    if (params.body === editable || params.body === revised) {
      edits.push(params);
      if (params.body === editable) throw new Error("Fixture rejected editable follow-up");
    }
    if (params.body !== followupBody) return send(params);
    followupDispatches.push(params);
    const receipt = send(params);
    if (followupDispatches.length === 1) throw new Error("Fixture lost follow-up receipt");
    return receipt;
  };
  try {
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
    assert.equal(Object.values(d.engine.get(first.id).tasks).filter((task) => task.body === followupBody).length, 1);
    assert.ok(followupDispatches[0].id);
    assert.equal(followupDispatches[0].id, followupDispatches[1].id);
    await openFollowup();
    await dispatch.waitFor({ state: "hidden" });
    assert.notEqual(followupDispatches[2].id, followupDispatches[0].id);
    assert.equal(Object.values(d.engine.get(first.id).tasks).filter((task) => task.body === followupBody).length, 2);
    await openFollowup(editable);
    await page.getByRole("alert").filter({ hasText: "Fixture rejected editable follow-up" }).waitFor();
    await page.getByLabel("任务说明").fill(revised);
    await dispatch.click();
    await dispatch.waitFor({ state: "hidden" });
    assert.equal(edits.length, 2);
    assert.ok(edits.every((request) => request.id));
    assert.notEqual(edits[0].id, edits[1].id);
  } finally {
    d.engine.send = send;
  }
  checks.push("an unchanged follow-up reuses its request after a lost receipt, and new or edited drafts use fresh identities");

  await page.getByRole("button", { name: "新合作" }).click();
  const newDialog = page.getByRole("heading", { name: "发起合作", exact: true });
  await newDialog.waitFor();
  await page.keyboard.press("Escape");
  await newDialog.waitFor({ state: "hidden" });
  const closeArrived = Promise.withResolvers();
  const releaseClose = Promise.withResolvers();
  const [handleRequest] = d.server.listeners("request");
  const holdClose = (request, response) => {
    if (request.method === "POST" && request.url === "/rpc") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      const end = response.end;
      response.end = function (...args) {
        const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (input.method !== "uiClosed")
          return end.apply(this, args);
        closeArrived.resolve(input.params.collab_id);
        void releaseClose.promise.then(() => {
          if (!this.destroyed) end.apply(this, args);
        });
        return this;
      };
    }
    handleRequest.call(d.server, request, response);
  };
  d.server.off("request", handleRequest);
  d.server.on("request", holdClose);
  const launchesBeforeHandoff = children.length;
  const closing = closeUi(page);
  let successor;
  try {
    const retiringId = await Promise.race([
      closeArrived.promise,
      setTimer(5000, undefined, { ref: false })
        .then(() => assert.fail("the closing window did not send its receipt request")),
    ]);
    successor = d.engine.create({
      cwd: home,
      title: "关闭期间排队的新合作",
      goal: "Wait for the retiring window before taking over",
    });
    assert.notEqual(successor.id, retiringId);
    await sleep(350);
    assert.equal(children.length, launchesBeforeHandoff, "the successor launched while its predecessor was closing");
  } finally {
    d.server.off("request", holdClose);
    d.server.on("request", handleRequest);
    releaseClose.resolve();
    await closing;
  }
  page = await attach(successor);
  const candidates = children.slice(launchesBeforeHandoff);
  assert.ok(candidates.length <= 2);
  assert.ok(candidates.slice(0, -1).every(({ child }) => child.exitCode === 0));
  checks.push("creation during a held close receipt waits for the old desktop and launches one successor");
  await closeUi(page);
  Object.assign(report, { createToCanvasMs, sendToArrowMs });
} catch (error) {
  failure = { error };
  recordDesktopQaFailure(reportPath, report, error);
}
desktopLifetime.abort();
await Promise.allSettled(launchRequests.map(({ result }) => result));
const cleanupErrors = await closeDesktopQaResources([
  () => browser?.close(),
  () => d?.close(),
  ...children.map(({ child }) => () => killTree(child, { requireWindowsTree: true })),
]);
const result = completeDesktopQaReport(reportPath, { ...report, at: new Date().toISOString() }, {
  failure, cleanupErrors,
});
console.log(JSON.stringify(result));
