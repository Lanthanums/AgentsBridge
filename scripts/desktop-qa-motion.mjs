import { withDesktopProbe, withNativeProbe } from "./desktop-qa-fixture.mjs";

/** @typedef {import("./desktop-qa-target.mjs").DesktopQaWindow} DesktopQaWindow */

/** @param {DesktopQaWindow["nativeWindow"]} nativeWindow @param {() => Promise<void>} action */
export async function countWindowChanges(nativeWindow, action) {
  return withNativeProbe(nativeWindow, scope => scope.evaluateHandle(({ window, replace }) => {
    const value = { bounds: 0, shape: 0 };
    const bounds = window.setBounds;
    const shape = window.setShape;
    replace(window, "setBounds", (...args) => {
      value.bounds++;
      return bounds.apply(window, args);
    });
    replace(window, "setShape", (...args) => {
      value.shape++;
      return shape.apply(window, args);
    });
    return value;
  }), async probe => {
    await action();
    return probe.evaluate(value => value);
  });
}

/** @param {DesktopQaWindow} selected @param {() => Promise<void>} transition */
export async function measureModeAnimation({ nativeWindow, page }, transition) {
  const duration = 650;
  const frames = await page.evaluateHandle((duration) => {
    const began = performance.now();
    /** @type {{intervals: number[], complete: boolean}} */
    const value = { intervals: [], complete: false };
    /** @type {number | undefined} */
    let last;
    /** @param {number} now */
    function frame(now) {
      // The first callback establishes the clock, not a frame interval.
      if (last !== undefined) value.intervals.push(now - last);
      last = now;
      if (now - began < duration) request = requestAnimationFrame(frame);
      else value.complete = true;
    }
    let request = requestAnimationFrame(frame);
    return { value, stop: () => cancelAnimationFrame(request) };
  }, duration);

  return withDesktopProbe(frames, async () => {
    const nativeCalls = await countWindowChanges(nativeWindow, transition);
    if (nativeCalls.bounds > 2 || nativeCalls.shape > 2)
      throw new Error("Repeated native animation calls: " + JSON.stringify(nativeCalls));
    await page.waitForTimeout(duration);
    const { complete, intervals } = await frames.evaluate((state) => state.value);
    const sorted = intervals.sort((a, b) => a - b);
    const maxMs = sorted.at(-1);
    const p95ms = sorted[Math.floor(sorted.length * 0.95)];
    if (!complete || maxMs === undefined || p95ms === undefined ||
        sorted.some((ms) => !Number.isFinite(ms) || ms <= 0))
      throw new Error("Incomplete animation frame measurement");
    return { nativeCalls, frameCount: sorted.length, p95ms, maxMs };
  });
}

// Electron reports the whole app, including GPU and utility processes.
// The stopped avatar comparison uses only processes present at both reads.
// The overall note budget includes processes started during the interval.
/**
 * @param {Pick<DesktopQaWindow, "app" | "page">} selected
 * @param {"all" | "continuing"} processes
 */
export async function measureIdleCpu({ app, page }, processes) {
  async function sample() {
    const rows = await app.evaluate(({ app }) => app.getAppMetrics().map(({ pid, cpu }) =>
      ({ pid, seconds: cpu.cumulativeCPUUsage ?? 0 })));
    /** @type {Map<number, number>} */
    const values = new Map();
    for (const { pid, seconds } of rows) {
      if (!Number.isSafeInteger(pid) || pid <= 0 || values.has(pid) || !Number.isFinite(seconds) || seconds < 0)
        throw new Error("Invalid Electron CPU sample");
      values.set(pid, seconds);
    }
    if (!values.size) throw new Error("Missing Electron CPU sample");
    return values;
  }
  const before = await sample();
  const start = performance.now();
  await page.waitForTimeout(5000);
  const after = await sample();
  const elapsedMs = performance.now() - start;
  let cpuSeconds = 0;
  for (const [pid, usage] of after) {
    const baseline = before.get(pid) ?? (processes === "all" ? 0 : usage);
    cpuSeconds += Math.max(0, usage - baseline);
  }
  if (!Number.isFinite(cpuSeconds) || !Number.isFinite(elapsedMs) || Math.round(elapsedMs) <= 0)
    throw new Error("Invalid Electron CPU interval");
  return { elapsedMs, cpuSeconds };
}

/**
 * @param {DesktopQaWindow["page"]} page
 * @param {(count: () => Promise<number>) => Promise<void>} verify
 */
export async function withSurfaceAnimationCount(page, verify) {
  const probe = await page.evaluateHandle(() => {
    const animate = Element.prototype.animate;
    let count = 0;
    const observed = new Proxy(animate, {
      apply(fn, self, args) {
        if (self.matches("#root > main")) count++;
        return Reflect.apply(fn, self, args);
      },
    });
    Object.defineProperty(Element.prototype, "animate", { value: observed });
    return {
      count: () => count,
      stop() { Object.defineProperty(Element.prototype, "animate", { value: animate }); },
    };
  });
  return withDesktopProbe(probe, () => verify(() => probe.evaluate(state => state.count())));
}
