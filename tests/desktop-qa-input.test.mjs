import assert from "node:assert/strict";
import { createVerificationWriter, withProbeOutput } from "../scripts/verification-run.mjs";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { createDesktopInput, observeNativeDrag } from "../scripts/desktop-qa-input.mjs";
import { runPowerShell } from "./fixtures/powershell.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";

test("the PowerShell driver checks the owner and records partial clicks with native calls replaced", {
  skip: process.platform !== "win32",
}, () => {
  const result = runPowerShell([
    "-File",
    join(import.meta.dirname, "./fixtures/windows-qa-input.ps1"),
    join(import.meta.dirname, "../scripts/native-input-qa.ps1"),
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), ["pressed", "released", "pressed", "released"]);
});

// Supply no executable. All actions terminate in this synchronous recorder.
function fixture(run = () => "") {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(0x100000001n);
  const window = {
    getBounds: () => ({ x: -200, y: 5 }),
    getNativeWindowHandle: () => buffer,
  };
  const screen = {
    getCursorScreenPoint: () => ({ x: 14, y: 23 }),
    getDisplayNearestPoint: () => ({ workArea: { x: -1000, width: 960 } }),
    dipToScreenPoint: ({ x, y }) => ({ x: x * 2, y: y * 2 }),
  };
  const selected = {
    app: {
      process: () => ({ pid: process.pid + 1 }), // Windows shell wrapper
      evaluate: (fn, args) => {
        assert.equal(args.window, selected.nativeWindow);
        return fn({ screen }, { ...args, window });
      },
    },
    nativeWindow: { evaluate: (fn) => fn(window) },
  };
  const entries = [], calls = [];
  const input = createDesktopInput(selected, entries, (script, args) => {
    calls.push([script, ...args]);
    return run(args, entries.at(-1));
  });
  return { input, entries, calls, buffer, screen };
}

test("physical input follows the verified Electron owner, scaling, dock strip and release point", async () => {
  const { input, entries, calls } = fixture((_, entry) =>
    entry.Button === "Down" ? "pressed\r\n" : entry.Button === "Up" ? "released\n" : "");
  await input.resize();
  await input.wheel(10.6, 7, -120);
  await input.dock();
  await input.dock("Click");
  await input.move(25, 0, "Down");
  await input.sweep(25, 0, -135, 120);
  await input.move(-70, 22);
  await input.releaseAtEdge();
  input.release();
  assert.deepEqual(entries.map(e => [e.action, e.X, e.Y, e.Button, e.DeltaX, e.DeltaY]), [
    ["Resize", undefined, undefined, undefined, undefined, undefined],
    ["Wheel", -378, 24, undefined, undefined, -120],
    ["Pointer", -102, 56, "Move", undefined, undefined],
    ["Pointer", -102, 56, "Click", undefined, undefined],
    ["Pointer", -350, 10, "Down", undefined, undefined],
    ["Sweep", -350, 10, undefined, -135, 120],
    ["Pointer", -540, 54, "Move", undefined, undefined],
    ["Pointer", -120, 46, "Up", undefined, undefined],
  ]);
  assert.equal(calls.length, entries.length);
  for (const [i, args] of calls.entries()) {
    assert.deepEqual(args.slice(0, 4), ["native-input-qa", "-Action", entries[i].action, "-ReportButtonState"]);
    assert.equal(args[args.indexOf("-WindowHandle") + 1], "4294967297");
    assert.equal(args[args.indexOf("-WindowProcessId") + 1], String(process.pid));
    assert.equal(entries[i].ok, true);
    assert.ok(Date.parse(entries[i].at));
  }
});

test("an unconfirmed press cannot release an unrelated button, but a delivered edge survives a failed command", async () => {
  for (const [button, output, release] of [
    ["Down", "", false],
    ["Down", "pressed\r\n", true],
    ["Click", "pressed\nreleased\n", false],
    ["Click", "pressed\n", true],
  ]) {
    const failure = Object.assign(new Error("exit"), { stdout: output, stderr: " driver failed\r\n" });
    const { input, entries } = fixture((_, entry) => {
      if (entry.action === "Release") return "released\n";
      throw failure;
    });
    await assert.rejects(input.move(1, 2, button), error =>
      error.cause === failure && error.message === "Native input Pointer failed: driver failed");
    input.release();
    input.release();
    assert.equal(entries[0].ok, false);
    assert.equal(entries[0].error, "driver failed");
    assert.deepEqual(entries.map(e => e.action), release ? ["Pointer", "Release"] : ["Pointer"]);
  }
});

test("a failed up retains release ownership until success and records cleanup separately", async () => {
  for (const delivered of [true, false]) {
    const { input, entries } = fixture((_, entry) => {
      if (entry.Button === "Down") return "pressed";
      if (entry.Button === "Up") throw Object.assign(Error("late failure"), { stdout: delivered ? "released" : "" });
      throw Error("cleanup");
    });
    await input.move(0, 0, "Down");
    await assert.rejects(input.dock("Click"), /button state/);
    await assert.rejects(input.move(0, 0, "Up"), /late failure/);
    if (delivered) input.release();
    else assert.throws(input.release, /cleanup/);
    assert.deepEqual(entries.map(entry => entry.error), delivered ? [undefined, "late failure"] : [undefined, "late failure", "cleanup"]);
  }
  const { input, entries } = fixture();
  await assert.rejects(input.move(0, 0, "Down"), /Missing native press receipt/);
  input.release();
  assert.deepEqual(entries.map(entry => entry.action), ["Pointer", "Release"]);
});

test("simultaneous presses cannot both pass while resolving the same target", async () => {
  const { input, entries } = fixture((_, entry) => entry.Button === "Down" ? "pressed" : "released");
  const outcomes = await Promise.allSettled([input.move(3, 4, "Down"), input.dock("Down")]);
  input.release();
  assert.deepEqual(outcomes.map(o => o.status).sort(), ["fulfilled", "rejected"]);
  assert.deepEqual(entries.map(entry => entry.action), ["Pointer", "Release"]);
});

test("invalid window handles, coordinates or button sequences stop before dispatch", async () => {
  const { input, calls, buffer, screen } = fixture();
  await assert.rejects(input.releaseAtEdge(), /button state/);
  await assert.rejects(input.sweep(1, 2, 3, 4), /held pointer/);
  await assert.rejects(input.wheel(NaN, 0, 120), /fixture coordinates/);
  screen.dipToScreenPoint = () => ({ x: Infinity, y: 0 });
  await assert.rejects(input.move(0, 0), /physical pointer/);
  buffer.fill(0);
  await assert.rejects(input.resize(), /native window identity/);
  assert.equal(calls.length, 0);
});

test("the current gesture owns its samples, timing and release, including a buffered final counter", async () => {
  const start = { type: "start", docked: false };
  const held = { type: "native-held" };
  const stats = (sample) => ({ type: "native-stats", sample });
  const end = { type: "end", moved: true, reason: "native-release" };
  const previous = [start, held, stats("stats 64 500"), end];
  for (const events of [
    [], [start, held, end], [start, held, stats("stats ? 0"), end], previous.slice(0, 3),
    [stats("stats 80 20")], [start, held, stats("stats 41.25 80"), end],
    [start, held, stats("stats 39 500"), end], [start, held, stats("stats 64 500"), stats("stats 60 501"), end],
    [start, held, stats("stats 64 500"), stats("stats 66 499"), end],
    [start, held, stats("stats 9007199254740992 500"), end],
    [start, held, stats("stats 64 500"), { ...end, moved: "true" }],
    [start, held, stats("stats 64 500"), { ...end, reason: "pointer-cancel" }],
    [start, held, { type: "native-monitor-unavailable" }, ...previous], [null, ...previous],
  ]) {
    const trace = [...previous];
    const finish = await observeNativeDrag({ evaluate: () => trace }, "floater");
    trace.push(...events);
    await assert.rejects(finish(), /native|Native/, JSON.stringify(events));
  }
  const trace = [...previous];
  const finish = await observeNativeDrag({ evaluate: () => trace }, "floater");
  trace.push(start, held, stats("stats 32 45"), stats("stats 40 80"), stats("stats 40 80"), end);
  assert.equal(await finish(), 40);
});

test("drag observation rejects a rewritten prefix even when the new gesture would pass", async () => {
  const dir = fixtureDirectory("ab-native-drag-prefix-");
  const path = join(dir, "drag-trace.json");
  const writer = createVerificationWriter(join(dir, "report.json"));
  writer.publish({ ok: false });
  const destination = writer.attachment("drag-trace.json");
  for (const change of ["replace", "edit", "unchanged"]) {
    let trace = [{ type: "end", at: 10, bounds: { x: 1 } }];
    const finish = await observeNativeDrag({ evaluate: () => trace }, "ball", destination);
    if (change === "replace") trace = [{ type: "end", at: 11, bounds: { x: 1 } }];
    if (change === "edit") trace[0].bounds.x = 2;
    if (change === "unchanged") trace = structuredClone(trace);
    trace.push({ type: "start", docked: true }, { type: "native-held" },
      { type: "end", moved: true, reason: "pointer-up" });
    if (change === "unchanged") assert.equal(await finish(), 0);
    else await assert.rejects(finish(), /Native drag trace changed/);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), trace);
  }
});

test("a ball release can race statistics and the complete trace survives a failed check", async () => {
  const dir = fixtureDirectory("ab-native-ball-");
  const path = join(dir, "drag-trace.json");
  const writer = createVerificationWriter(join(dir, "report.json"));
  writer.publish({ ok: false });
  const destination = writer.attachment("drag-trace.json");
  const trace = [{ type: "start", docked: false }];
  const app = { evaluate: () => trace };
  const finish = await observeNativeDrag(app, "ball", destination);
  trace.push({ type: "start", docked: true }, { type: "native-held" }, { type: "end", moved: true, reason: "pointer-up" });
  assert.equal(await finish(), 0);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), trace);
  const next = await observeNativeDrag(app, "ball", destination);
  trace.push({ type: "start", docked: false }, { type: "native-held" }, { type: "end", moved: true, reason: "pointer-up" });
  await assert.rejects(next(), /Incomplete native ball/);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), trace);
  await assert.rejects(observeNativeDrag({ evaluate: () => ({}) }, "floater"), /Missing native drag trace/);
});

test("a native screenshot requires the exact clipping result, physical dimensions and published bytes", async () => {
  const dir = fixtureDirectory("ab-native-clipping-");
  const path = join(dir, "capture with spaces.png");
  const image = readFileSync(new URL("../assets/app-icon.png", import.meta.url));
  const writer = createVerificationWriter(join(dir, "report.json"));
  writer.publish({ ok: false });
  const destination = writer.attachment("capture with spaces.png");
  let bytes = image;
  const valid = {
    regionType: 3, cornerDrawn: false, centerDrawn: true,
    width: image.readUInt32BE(16), height: image.readUInt32BE(20),
    sha256: createHash("sha256").update(image).digest("hex").toUpperCase(),
  };
  let response = JSON.stringify(valid);
  const { input, calls } = fixture(args => {
    if (bytes) writeFileSync(args.at(-1), bytes);
    return response;
  });
  await input.inspect(destination);
  assert.deepEqual(calls[0].slice(0, -1), [
    "inspect-compact-window", "-WindowHandle", "4294967297", "-WindowProcessId", String(process.pid), "-ScreenshotPath",
  ]);
  assert.notEqual(calls[0].at(-1), path);
  assert.deepEqual(readFileSync(path), image);
  for (const changes of [
    { regionType: 2 }, { cornerDrawn: undefined }, { cornerDrawn: 0 }, { centerDrawn: "false" },
    { height: 0 }, { width: undefined }, { height: valid.height + 1 }, { sha256: undefined }, { sha256: "old" },
  ]) {
    response = JSON.stringify({ ...valid, ...changes });
    await assert.rejects(input.inspect(destination), /native clipping|Native capture/);
  }
  for (response of ["", "null", "[]", "false", "{}"]) await assert.rejects(input.inspect(destination));
  response = JSON.stringify(valid);
  bytes = image.subarray(0, 30);
  await assert.rejects(input.inspect(destination), /Native capture/);
  bytes = undefined;
  // A matching earlier image cannot stand in for a missing new capture.
  await assert.rejects(input.inspect(destination), { code: "ENOENT" });
  assert.deepEqual(readFileSync(path), image);
  for (const call of calls) assert.equal(existsSync(dirname(call.at(-1))), false);

  const other = fixtureDirectory("ab-native-output-");
  mkdirSync(join(other, "outputs"));
  symlinkSync(dir, join(other, "outputs", "link"), "junction");
  const before = calls.length;
  await assert.rejects(withProbeOutput(other, join(other, "outputs", "link", "report.json"), async (linked) => {
    linked.publish({ ok: false });
    await input.inspect(linked.attachment("img.png"));
  }), /directory/);
  assert.equal(calls.length, before);
});

test("native inspection never publishes unverified pixels over a previous capture", async () => {
  const dir = fixtureDirectory("ab-native-publication-");
  const path = join(dir, "result.png");
  const image = readFileSync(new URL("../assets/app-icon.png", import.meta.url));
  const writer = createVerificationWriter(join(dir, "report.json"));
  writer.publish({ ok: false });
  const destination = writer.attachment("result.png");
  const fault = new Error("native capture failed");
  const failures = {
    mismatch: /Native capture does not match/,
    parse: SyntaxError,
    fault: error => error === fault,
    omitted: { code: "ENOENT" },
  };
  for (const [stage, expected] of Object.entries(failures)) {
    writeFileSync(path, "previous");
    const { input, calls } = fixture(args => {
      const capture = args[args.indexOf("-ScreenshotPath") + 1];
      if (stage !== "omitted") writeFileSync(capture, image);
      if (stage === "fault") throw fault;
      if (stage === "parse") return "invalid";
      return JSON.stringify({
        regionType: 3, cornerDrawn: false, centerDrawn: true,
        width: image.readUInt32BE(16), height: image.readUInt32BE(20), sha256: "mismatch",
      });
    });
    await assert.rejects(input.inspect(destination), expected);
    assert.equal(readFileSync(path, "utf8"), "previous");
    assert.equal(calls.length, 1);
    assert.equal(existsSync(dirname(calls[0].at(-1))), false);
  }
});
