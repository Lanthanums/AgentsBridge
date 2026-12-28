import assert from "node:assert/strict";
import { join } from "node:path";
import { callEndpoint } from "../src/bridge/client.mjs";
import { isModelCatalog } from "../src/desktop/desktop-replies.mjs";
import { saveScreenshot } from "./browser-run.mjs";
import { requestCollaborationSelection } from "./desktop-qa-history.mjs";
import { withProbeEnvironment } from "./verification-run.mjs";

// Configure the fixture before starting the daemon. Create each workspace
// only when its draft scenario needs it, so missing paths remain observable.
/**
 * @param {string} home
 * @param {string} fakeCliPath
 * @param {import("./verification-run.mjs").ConfigureProbe} configure
 * @param {Pick<import("./verification-run.mjs").VerificationWriter, "attachment">} writer
 */
export function prepareDraftCatalogs(home, fakeCliPath, configure, writer) {
  const alternateWorkspace = join(home, "alternate-draft-workspace");
  const highEffortWorkspace = join(home, "high-only-effort-workspace");
  configure({
    MESH_DSH_BIN: fakeCliPath,
    MESH_KIMI_MAIN: fakeCliPath,
    MESH_CODEX_EXE: join(home, "missing-codex.exe"),
    FAKE_MODE: "catalog",
    FAKE_CATALOG_ALTERNATE_WORKSPACE: alternateWorkspace,
    FAKE_CATALOG_HIGH_ONLY_WORKSPACE: highEffortWorkspace,
  });

  /**
   * @typedef {ReturnType<typeof import("./desktop-qa-history.mjs").seedPagingHistory>} History
   * @param {import("playwright").Page} page
   * @param {Pick<import("./desktop-qa-target.mjs").FixtureDaemon, "engine" | "descriptor">} daemon
   * @param {Pick<History, "createDraftWorkspace">} history
   * @param {import("./desktop-qa-report.mjs").DesktopQaProgress} run
   */
  return async function verifyDraftCatalogs(page, daemon, history, run) {
    const { createDraftWorkspace } = history;
    const { checks } = run;
    await chooseAgentSettings();
    await verifyWorkspaceChanges();
    await verifyDispatchWorkspace();

    async function chooseAgentSettings() {
      run.phase = "choose model and effort from ACP catalogs";
      await page.getByRole("button", { name: "新合作", exact: true }).click();
      await page.locator(".execution-settings summary").click();
      for (const agent of ["DSH", "Kimi"]) {
        const model = page.getByLabel(`${agent} 模型`, { exact: true });
        const effort = page.getByLabel(`${agent} 思考强度`, { exact: true });
        await model.selectOption("fixture-alternate");
        await effort.selectOption("low");
        assert.equal(await model.inputValue(), "fixture-alternate");
        assert.equal(await effort.inputValue(), "low");
      }
      await saveScreenshot(page, writer.attachment("execution-settings.png"));
      checks.push(
        "initiator can choose a model and low effort from each DSH/Kimi ACP fixture catalog",
      );
    }

    async function verifyWorkspaceChanges() {
      run.phase = "invalidate the current effort options when returning to a recently selected model";
      const dsh = page.locator(".execution-agent").filter({ has: page.getByLabel("DSH 模型", { exact: true }) });
      const dshModel = dsh.getByLabel("DSH 模型", { exact: true });
      const dshEffort = dsh.getByLabel("DSH 思考强度", { exact: true });
      const switches = await dsh.evaluate(async (panel) => {
        const model = panel.querySelector('select[aria-label="DSH 模型"]');
        const effort = panel.querySelector('select[aria-label="DSH 思考强度"]');
        if (!(model instanceof HTMLSelectElement) || !(effort instanceof HTMLSelectElement))
          throw new Error("Missing DSH model or effort selection");
        const disabled = [];
        for (const selected of ["fixture-primary", "fixture-alternate"]) {
          model.value = selected;
          model.dispatchEvent(new Event("change", { bubbles: true }));
          await Promise.resolve();
          disabled.push(effort.disabled);
        }
        return disabled;
      });
      assert.deepEqual(switches, [true, true], "each model selection must wait for its own effort result");
      await dsh.locator("select[aria-label='DSH 思考强度']:enabled").waitFor();
      await dshEffort.selectOption("low");
      checks.push("returning to a previous model waits for the new read before enabling effort choices");

      run.phase = "replace and retry model options after changing the workspace";
      const directory = page.getByLabel("项目目录", { exact: true });
      const originalDirectory = await directory.inputValue();
      const nextDirectory = join(home, "model-options-workspace");
      await directory.fill(nextDirectory);
      await dsh.locator("select[aria-label='DSH 思考强度']:disabled").waitFor();
      assert.equal(await dshModel.inputValue(), "fixture-alternate");
      const retry = dsh.getByRole("button", { name: "重试读取", exact: true });
      await retry.waitFor();
      assert.equal(await dshEffort.isDisabled(), true);
      assert.equal(await dshEffort.inputValue(), "low", "the draft should show its saved effort while the catalog is unavailable");
      const nextDraft = createDraftWorkspace(nextDirectory);
      await retry.click();
      await dsh.locator("select[aria-label='DSH 思考强度']:enabled").waitFor();
      assert.equal(await dshEffort.inputValue(), "low");
      assert.equal(await retry.count(), 0);
      await directory.fill(originalDirectory);
      checks.push("a changed workspace invalidates previous effort options, and retry restores the selection");

      run.phase = "show the saved effort omitted by a replacement catalog";
      createDraftWorkspace(highEffortWorkspace);
      await directory.fill(highEffortWorkspace);
      await dshEffort.locator('option[value="high"]').waitFor({ state: "attached" });
      assert.equal(await dshEffort.inputValue(), "low");
      assert.ok(await dshEffort.locator('option[value="low"]').evaluate(option =>
        option instanceof HTMLOptionElement && option.disabled));
      await dshEffort.selectOption("");
      assert.equal(await dshEffort.inputValue(), "");
      checks.push("a saved effort remains visible during a failed read or when a new workspace omits it");

      run.phase = "detect CLI availability in the draft workspace";
      await page.locator(".execution-settings summary").click();
      const missingWorkspace = join(home, "missing-workspace-cli");
      const missingDraft = createDraftWorkspace(missingWorkspace);
      await withProbeEnvironment(async temporary => {
        temporary({ MESH_DSH_BIN: nextDraft.enableDsh() });
        const option = page.locator(".agent-option.agent-dsh");
        await directory.fill(missingWorkspace);
        await option.locator(".option-availability[data-available='false']").waitFor({ timeout: 5000 });
        assert.equal(await option.getByRole("checkbox").isDisabled(), true);
        run.phase = "ignore a previous missing-CLI result after switching away and back";
        missingDraft.enableDsh();
        const selections = await directory.evaluate(async (input, paths) => {
          const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
          const checkbox = document.querySelector(".agent-option.agent-dsh input");
          if (!(input instanceof HTMLInputElement) || !setValue ||
              !(checkbox instanceof HTMLInputElement) || checkbox.type !== "checkbox")
            throw new Error("Missing draft directory input or DSH participant checkbox");
          const observed = [];
          for (const path of paths) {
            setValue.call(input, path);
            input.dispatchEvent(new Event("input", { bubbles: true }));
            await Promise.resolve();
            observed.push({ disabled: checkbox.disabled, checked: checkbox.checked });
          }
          return observed;
        }, [nextDirectory, missingWorkspace]);
        assert.deepEqual(selections, [
          { disabled: false, checked: true },
          { disabled: false, checked: true },
        ]);
        await option.locator(".option-availability[data-available='true']").waitFor({ timeout: 5000 });
        checks.push("returning to a workspace uses the new CLI availability read and keeps the chosen participant");
        await directory.fill(nextDirectory);
        await option.locator(".option-availability[data-available='true']").waitFor({ timeout: 5000 });
        assert.equal(await option.getByRole("checkbox").isEnabled(), true);
      });
      checks.push("a new collaboration detects a relative CLI from its own workspace");
    }

    async function verifyDispatchWorkspace() {
      run.phase = "keep an open dispatch draft scoped to its own workspace";
      await page.getByRole("button", { name: "返回", exact: true }).click();
      createDraftWorkspace(alternateWorkspace);
      const targetDraft = await daemon.engine.create({
        cwd: home,
        title: "Draft fixture target",
        goal: "Read model options for this workspace",
        participants: ["dsh"],
      });
      await requestCollaborationSelection(page, targetDraft.id);
      const currentCollaboration = page.getByLabel("选择合作").locator("option:checked");
      await currentCollaboration.filter({ hasText: "Draft fixture target" }).waitFor({ state: "attached" });
      await page.getByRole("button", { name: "追加任务", exact: true }).click();
      await page.getByLabel("接收任务的 agent").selectOption("dsh");
      const alternate = await daemon.engine.create({
        cwd: alternateWorkspace,
        title: "Draft fixture alternate",
        goal: "Keep this separate from the existing draft",
        participants: ["dsh"],
      });
      const alternateModels = await callEndpoint(daemon.descriptor, "modelOptions", {
        to: "dsh",
        cwd: alternate.cwd,
      });
      assert.ok(isModelCatalog(alternateModels, "dsh"), "Invalid DSH model catalog");
      assert.ok(alternateModels.models?.some(({ id }) => id === "fixture-workspace-specific"));
      await requestCollaborationSelection(page, alternate.id);
      await currentCollaboration.filter({ hasText: "Draft fixture alternate" }).waitFor({ state: "attached" });
      await page.locator(".create-dialog .draft-target").filter({ hasText: "Draft fixture target" }).waitFor();
      await page.locator(".execution-settings summary").click();
      const scopedModel = page.getByLabel("DSH 模型", { exact: true });
      await scopedModel.selectOption("fixture-primary");
      assert.equal(await scopedModel.locator('option[value="fixture-workspace-specific"]').count(), 0, "the draft loaded a model from the visible collaboration's workspace");
      await page.getByRole("button", { name: "返回", exact: true }).click();
      await requestCollaborationSelection(page, "history-39");
      checks.push("an open dispatch draft keeps its original workspace after selecting another collaboration");
    }
  };
}
