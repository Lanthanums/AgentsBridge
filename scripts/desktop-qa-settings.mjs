import assert from "node:assert/strict";

// Inspect the actual submenu. A closed menu also contains zero ghost checkboxes.
/**
 * @param {import("playwright").Page} page
 * @param {(threshold: import("playwright").Locator) => Promise<unknown>} inspect
 */
export async function verifyDisplaySettings(page, inspect) {
  const trigger = page.getByRole("button", { name: "设置", exact: true });
  const menu = page.getByRole("group", { name: "设置", exact: true });
  await trigger.click();
  await menu.getByRole("button", { name: "显示", exact: true }).click();
  const threshold = menu.getByRole("spinbutton", { name: "思考较久阈值（秒）" });
  await threshold.waitFor();
  assert.equal(await page.getByRole("checkbox", { name: "幽灵模式" }).count(), 0);
  await inspect(threshold);
  // Escape can close just the child menu. Leave the whole menu closed.
  if (await menu.isVisible()) await trigger.click();
  await menu.waitFor({ state: "hidden" });
}
