import { windowBoundsTolerance } from "../src/desktop/window-geometry.mjs";

/** @typedef {import("./desktop-qa-target.mjs").DesktopQaWindow} DesktopQaWindow */

// The label on a screenshot is only valid once both processes have
// reached the requested size. Odd widths can round by a DIP at 150%.
/** @param {DesktopQaWindow} selected @param {import("electron").Size & Partial<import("electron").Point>} size */
export async function resizeForLayout({ page, nativeWindow }, size) {
  const { width, height } = size;
  const actual = await nativeWindow.evaluate((window, target) => {
    window.setBounds(target);
    return window.getBounds();
  }, size);
  const tolerance = windowBoundsTolerance;
  if (!(Math.abs(actual.width - width) <= tolerance && Math.abs(actual.height - height) <= tolerance))
    throw new Error(`Expected native size ${width}x${height}, observed ${actual.width}x${actual.height}`);
  await page.waitForFunction(({ width, height, tolerance }) =>
    Math.abs(innerWidth - width) <= tolerance && Math.abs(innerHeight - height) <= tolerance,
  { width, height, tolerance }, { timeout: 4000 });
  // Let the graph's ResizeObserver and the resulting React commit paint.
  await page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
  ));
}

/** @param {import("playwright").Page} page @param {"pair" | "grid" | "resize"} scene */
export async function verifyAgentLayout(page, scene) {
  await page.evaluate((view) => {
    /** @param {string} selector @param {ParentNode} [root] */
    function element(selector, root = document) {
      const node = root.querySelector(selector);
      if (!node) throw new Error("Missing layout element " + selector);
      return node;
    }
    /** @param {Element} el */
    function bounds(el) {
      const rect = el.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) throw new Error("Empty layout element " + el.className);
      return rect;
    }
    const canvas = element(".canvas");
    const nodes = [...canvas.querySelectorAll(".agent-node")].map((node) => {
      const button = element(".node-disc", node);
      const name = button.getAttribute("aria-label");
      const disc = bounds(button);
      const icon = bounds(element(".agent-icon", button));
      const x = (icon.left + icon.right - disc.left - disc.right) / 2;
      const y = (icon.top + icon.bottom - disc.top - disc.bottom) / 2;
      if (Math.abs(x) > 0.2 || Math.abs(y) > 0.2)
        throw new Error("Misaligned agent icon: " + JSON.stringify({ name, x, y }));
      return { name, box: bounds(node), disc, status: bounds(element(".agent-status", node)) };
    });
    const expected = view === "pair" ? 2 : 4;
    if (nodes.length !== expected) throw new Error(`Expected ${expected} visible agents, found ${nodes.length}`);
    if (view === "pair") return;

    const chips = [...canvas.querySelectorAll(".message-chip")].map(bounds);
    if (!chips.length) throw new Error("Expected messages in the four-agent grid");
    const area = bounds(canvas);
    if (view === "grid") {
      for (const box of [...nodes.map(node => node.box), ...chips]) {
        if (box.left < area.left - 1 || box.top < area.top - 1 || box.right > area.right + 1 || box.bottom > area.bottom + 1)
          throw new Error("Four-agent layout overflow: " + JSON.stringify(box));
      }
    }
    for (const [i, current] of nodes.entries()) {
      const a = current.box;
      for (const other of nodes.slice(i + 1)) {
        const b = other.box;
        const horizontal = Math.max(a.left - b.right, b.left - a.right);
        const vertical = Math.max(a.top - b.bottom, b.top - a.bottom);
        const minimum = view === "grid" ? -1 : 12;
        if (Math.max(horizontal, vertical) < minimum)
          throw new Error(`Node spacing: ${current.name}, ${other.name}`);
      }
    }
    if (view === "grid") return;

    const stage = bounds(element(".graph-stage", canvas));
    for (const { box, disc, status, name } of nodes) {
      if (box.top < stage.top + 12 || box.left < stage.left || box.right > stage.right || box.bottom > stage.bottom)
        throw new Error("Node outside stage: " + name);
      for (const r of [disc, status])
        if (chips.some(c => c.left < r.right && c.right > r.left && c.top < r.bottom && c.bottom > r.top))
          throw new Error("Message overlaps an agent icon or status: " + name);
    }
    const note = element(".note");
    const footer = bounds(element("footer", note));
    const actions = bounds(element(".reviewbar"));
    if (actions.bottom > footer.top + 1 || actions.top < 0 || actions.right > innerWidth)
      throw new Error("Fixed actions overflow");
    if (Math.abs(bounds(element(".heading h1")).top - bounds(element(".brand-mark")).top) > 1)
      throw new Error("Brand alignment");
    if (note.scrollWidth > note.clientWidth) throw new Error("Horizontal overflow");
  }, scene);
}

/** @param {import("playwright").Page} page */
export async function verifyDarkContrast(page) {
  const contrast = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    /** @param {string} token */
    function luminance(token) {
      const color = style.getPropertyValue(token).trim();
      if (!/^#[\da-f]{6}$/i.test(color)) throw new Error("Expected an opaque RGB token: " + token);
      /** @param {number} index */
      function channel(index) {
        const value = parseInt(color.slice(index, index + 2), 16) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      }
      return channel(1) * 0.2126 + channel(3) * 0.7152 + channel(5) * 0.0722;
    }
    /** @param {number} a @param {number} b */
    const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const surface = luminance("--surface-1");
    return {
      cta: Math.min(...["--cta", "--cta-hover"].map(token => ratio(1, luminance(token)))),
      body: Math.min(...["--text", "--muted", "--accent"].map(token => ratio(luminance(token), surface))),
    };
  });
  if (![contrast.cta, contrast.body].every(value => Number.isFinite(value) && value >= 4.5))
    throw new Error("Dark contrast regression: " + JSON.stringify(contrast));
  return contrast;
}

/** @param {import("playwright").Locator} picker @param {"closed" | "open"} state */
export async function verifyHistoryPicker(picker, state) {
  await picker.evaluate((select, mode) => {
    if (!(select instanceof HTMLSelectElement)) throw new Error("Missing history select");
    const option = select.selectedOptions[0];
    if (!option) throw new Error("Missing selected history option");
    if (mode === "open") {
      const rect = option.getBoundingClientRect();
      if (!(getComputedStyle(select).appearance === "base-select" &&
          rect.width > 0 && rect.height > 0 &&
          rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight &&
          parseFloat(getComputedStyle(option).borderRadius) > 0))
        throw new Error("History popup is hidden, clipped or has native square corners");
      return;
    }
    const picker = select.closest(".history-picker");
    const arrow = picker?.querySelector(".picker-arrow");
    const title = select.querySelector(".history-value .choice-title");
    const create = document.querySelector(".new-button");
    if (!picker || !arrow || !title || !create) throw new Error("Missing history picker elements");
    const box = picker.getBoundingClientRect();
    const marker = arrow.getBoundingClientRect();
    if (!(getComputedStyle(title).textOverflow === "ellipsis" &&
        parseFloat(getComputedStyle(select).paddingRight) >= 28 &&
        marker.width > 0 && marker.height > 0 && marker.left >= box.left && marker.right <= box.right &&
        box.right <= create.getBoundingClientRect().left))
      throw new Error("History picker text/arrow bounds overlap");
  }, state);
}
