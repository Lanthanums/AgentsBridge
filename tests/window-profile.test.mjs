import assert from "node:assert/strict";
import fs, {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { mockBuiltin } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { floaterSize, noteSize } from "../src/desktop/window.mjs";
import { openWindowProfile } from "../src/desktop/window-profile.mjs";

test("the window profile preserves legacy positions and migrates floater size", () => {
  const home = fixtureDirectory("ab-window-profile-");
  const path = join(home, "window.json");
  const normal = { x: -450, y: 60, width: 620, height: 540 };
  const oldFloater = { x: -330, y: 100, width: 490, height: 90 };
  const old = JSON.stringify({
    layoutVersion: 3,
    normal,
    floater: oldFloater,
    floating: true,
    docked: false,
    preference: "retained",
  });
  writeFileSync(path, old);
  const profile = openWindowProfile(home);
  assert.deepEqual(profile.state.normal, normal);
  assert.deepEqual(profile.state.floater, { ...oldFloater, ...floaterSize });
  assert.equal(profile.state.layoutVersion, 4);
  assert.equal(readFileSync(path, "utf8"), old);
  profile.commit({ ...oldFloater, ...floaterSize }, { floating: true, docked: false });
  assert.equal(JSON.parse(readFileSync(path, "utf8")).layoutVersion, 4);

  profile.commit(
    { x: 150, y: 75, width: 45, height: 45 },
    {
      floating: true,
      docked: true,
    },
  );
  const reopened = openWindowProfile(home).state;
  assert.deepEqual(reopened, profile.state);
  assert.deepEqual(reopened.normal, normal);
  assert.equal(reopened.dockY, 75);
  assert.equal(reopened.preference, "retained");
});

test("malformed window state falls back without losing unrelated preferences", () => {
  const home = fixtureDirectory("ab-window-malformed-");
  const path = join(home, "window.json");
  for (const content of ["null", "[]", '"string"', "broken"]) {
    writeFileSync(path, content);
    assert.equal(openWindowProfile(home).state.floater, null);
  }
  writeFileSync(
    path,
    JSON.stringify({
      layoutVersion: 4,
      normal: { x: "invalid", y: 45, width: "invalid" },
      floater: [],
      floating: "invalid",
      dockY: "invalid",
      themePreference: "system",
    }),
  );
  const state = openWindowProfile(home).state;
  assert.deepEqual(state.normal, { y: 45, ...noteSize });
  assert.equal(state.floater, null);
  assert.equal(state.floating, undefined);
  assert.equal(state.dockY, undefined);
  assert.equal(state.themePreference, "system");
});

test("a failed replacement leaves the current window snapshot and no partial file", () => {
  const home = fixtureDirectory("ab-window-save-");
  const path = join(home, "window.json");
  const profile = openWindowProfile(home);
  const mode = { floating: false, docked: false };
  profile.commit({ x: 10, y: 20, ...noteSize }, mode);
  const state = profile.state;
  renameSync(path, path + ".original");
  mkdirSync(path);
  assert.throws(() => profile.commit({ x: 30, y: 40, ...noteSize }, mode));
  assert.equal(profile.state, state);
  assert.deepEqual(JSON.parse(readFileSync(path + ".original", "utf8")), state);
  assert.deepEqual(readdirSync(home).sort(), [
    "window.json",
    "window.json.original",
  ]);
  rmdirSync(path);
  renameSync(path + ".original", path);
  profile.commit({ x: 30, y: 40, ...noteSize }, mode);
  assert.deepEqual(openWindowProfile(home).state.normal, { x: 30, y: 40, ...noteSize });
});

test("docked preview and collapse reuse an identical persisted profile", () => {
  const home = fixtureDirectory("ab-window-preview-");
  const path = join(home, "window.json");
  const profile = openWindowProfile(home);
  const mode = { floating: true, docked: true };
  profile.commit({ x: 150, y: 75, width: 45, height: 45 }, mode);
  const prior = profile.state;
  const timestamp = 1_500_000_000;
  utimesSync(path, timestamp, timestamp);
  const before = statSync(path).mtimeMs;
  profile.commit({ x: -51, y: 75, width: 224, height: 45 }, mode);
  profile.commit({ x: 150, y: 75, width: 45, height: 45 }, mode);
  assert.equal(statSync(path).mtimeMs, before);
  assert.equal(profile.state, prior);
  const reopened = openWindowProfile(home);
  reopened.commit({ x: 150, y: 75, width: 45, height: 45 }, mode);
  assert.equal(statSync(path).mtimeMs, before);

  profile.commit({ x: 150, y: 76, width: 45, height: 45 }, mode);
  assert.equal(openWindowProfile(home).state.dockY, 76);
});

for (const change of ["missing", "replaced"]) test("an unchanged commit preserves both versions of a " + change + " profile", () => {
  const home = fixtureDirectory("ab-window-repair-");
  const path = join(home, "window.json");
  const profile = openWindowProfile(home);
  const mode = { floating: false, docked: false };
  const bounds = { x: 10, y: 20, ...noteSize };
  profile.commit(bounds, mode);
  const expected = readFileSync(path, "utf8");

  if (change === "missing") unlinkSync(path);
  else writeFileSync(path, "new external version");
  assert.throws(() => profile.commit(bounds, mode), /PUBLICATION_CONFLICT/);
  if (change === "missing") assert.equal(readdirSync(home).includes("window.json"), false);
  else assert.equal(readFileSync(path, "utf8"), "new external version");
  const candidate = readdirSync(home).find(name => name.endsWith(".tmp"));
  assert.equal(readFileSync(join(home, candidate), "utf8"), expected);
});

test("an unchanged commit repairs recoverable invalid UTF-8 in saved preferences", () => {
  const home = fixtureDirectory("ab-window-encoding-");
  const path = join(home, "window.json");
  const mode = { floating: false, docked: false };
  const bounds = { x: 10, y: 20, ...noteSize };
  const preference = "\ufffd";
  const valid = Buffer.from(JSON.stringify({
    preference, floater: null, layoutVersion: 4, normal: bounds, ...mode,
  }, null, 2));
  const offset = valid.indexOf(preference);
  writeFileSync(path, Buffer.concat([
    valid.subarray(0, offset), Buffer.from([0xff]), valid.subarray(offset + Buffer.byteLength(preference)),
  ]));

  const profile = openWindowProfile(home);
  assert.equal(profile.state.preference, preference);
  profile.commit(bounds, mode);
  assert.deepEqual(readFileSync(path), valid);
});

test("restored profile extensions are read-only all the way to nested array entries", () => {
  const home = fixtureDirectory("ab-window-extension-");
  const path = join(home, "window.json");
  const normal = { x: 35, y: 20, ...noteSize, extra: [{ scale: 1.5 }] };
  const preference = { views: [{ labels: ["saved"] }] };
  const data = { normal, preference, layoutVersion: 4 };
  writeFileSync(path, JSON.stringify(data));
  const profile = openWindowProfile(home);
  const previous = profile.state;
  assert.throws(() => { previous.normal.extra[0].scale = 3; }, TypeError);
  assert.throws(() => previous.preference.views[0].labels.push("leaked"), TypeError);
  profile.commit({ x: 0, y: 120, ...floaterSize }, { floating: true, docked: true });
  const reopened = openWindowProfile(home);
  assert.deepEqual(reopened.state.preference, preference);
  assert.deepEqual(reopened.state.normal, normal);
  assert.equal(previous.dockY, undefined);
});

test("native size changes preserve layout extensions without taking ownership of caller data", () => {
  const home = fixtureDirectory("ab-window-metadata-");
  const path = join(home, "window.json");
  const extra = JSON.parse('{"__proto__":{"keep":true},"future":{"presets":[1]}}');
  writeFileSync(path, JSON.stringify({ layoutVersion: 3, normal: { ...extra, x: 1 }, floater: extra }));
  const profile = openWindowProfile(home);
  for (const floating of [true, false]) {
    const key = floating ? "floater" : "normal";
    const bounds = { x: -100, y: 24, ...(floating ? floaterSize : noteSize) };
    const scale = { values: [1.25] };
    profile.commit({ ...bounds, scale }, { floating, docked: false });
    assert.deepEqual(profile.state[key], { ...extra, ...bounds, scale });
    scale.values.push(2);
    assert.throws(() => profile.state[key].scale.values.push(3), TypeError);
    assert.deepEqual(profile.state[key].scale.values, [1.25]);
    const after = profile.state;
    profile.commit(bounds, { floating, docked: false });
    assert.equal(profile.state, after);
    profile.commit({ ...bounds, y: 45 }, { floating, docked: false });
    assert.deepEqual(openWindowProfile(home).state[key], {
      ...extra, ...bounds, y: 45, scale: { values: [1.25] },
    });
    assert.equal(Object.getPrototypeOf(profile.state[key]), Object.prototype);
  }
});

test("a very deep saved preference does not overflow snapshot restoration", () => {
  const home = fixtureDirectory("ab-window-deep-");
  const depth = 15000;
  writeFileSync(join(home, "window.json"), '{"extra":' + "[".repeat(depth) + "0" + "]".repeat(depth) + "}");
  let value = openWindowProfile(home).state.extra;
  for (let i = 0; i < depth; i++) {
    assert.ok(Object.isFrozen(value));
    value = value[0];
  }
  assert.equal(value, 0);
});

for (const failure of ["busy", "denied once", "persistent", "newer file", "missing", "first save", "write", "unreadable syscall", "no space"]) {
  test(`window preference replacement handles ${failure} without publishing stale state`, (t) => {
    const home = fixtureDirectory("ab-profile-pending-");
    const path = join(home, "window.json");
    const existing = '{"theme":"light"}';
    const replacement = '{"theme":"dark"}';
    if (failure !== "first save") writeFileSync(path, existing);
    const profile = openWindowProfile(home);
    const previous = profile.state;
    const fault = Object.assign(new Error(failure), {
      code: failure === "no space" ? "ENOSPC" : failure === "busy" ? "EBUSY" : "EPERM",
      syscall: failure === "write" ? "write" : "rename",
    });
    if (failure === "unreadable syscall")
      Object.defineProperty(fault, "syscall", { get() { throw new Error("cannot inspect"); } });
    const original = fs.renameSync;
    let calls = 0;
    mockBuiltin(t, fs, "renameSync", (from, to) => {
      assert.equal(to, path);
      calls++;
      if (calls === 1) {
        if (failure === "newer file") writeFileSync(path, replacement);
        if (failure === "missing") unlinkSync(path);
        throw fault;
      }
      if (failure === "persistent") throw fault;
      original(from, to);
    });

    const commit = () => profile.commit({ x: 10, y: 24, ...noteSize }, { floating: false, docked: false });
    const retry = process.platform === "win32" && ["busy", "denied once", "persistent"].includes(failure);
    if (retry && failure !== "persistent") {
      commit();
      assert.equal(profile.state.normal.x, 10);
      assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), profile.state);
    } else {
      if (failure === "newer file" || failure === "missing") assert.throws(commit, /PUBLICATION_CONFLICT/);
      else assert.throws(commit, (error) => error === fault);
      assert.equal(profile.state, previous);
      if (failure !== "missing" && failure !== "first save")
        assert.equal(readFileSync(path, "utf8"), failure === "newer file" ? replacement : existing);
    }
    assert.equal(calls, retry ? 2 : 1);
    if (failure === "newer file" || failure === "missing") {
      const candidate = readdirSync(home).find(name => name.endsWith(".tmp"));
      assert.equal(JSON.parse(readFileSync(join(home, candidate))).normal.x, 10);
      assert.ok(readdirSync(home).some(name => name.endsWith(".ab-write.json")));
    } else assert.deepEqual(readdirSync(home), failure === "first save" ? [] : ["window.json"]);
  });
}

test("a changed preference alerts once, and a fresh reader can open a conflicted profile without overwriting it", () => {
  const home = fixtureDirectory("ab-profile-warning-");
  const path = join(home, "window.json");
  writeFileSync(path, JSON.stringify({ theme: "first" }));
  let notices = 0;
  const notify = () => { notices++; };
  const profile = openWindowProfile(home, notify);
  writeFileSync(path, JSON.stringify({ theme: "edited" }));
  for (let i = 0; i < 2; i++)
    assert.throws(() => profile.commit({ x: 1, y: 2, ...noteSize }, { floating: false, docked: false }), /PUBLICATION_CONFLICT/);
  assert.equal(notices, 1);
  const next = openWindowProfile(home, notify);
  assert.equal(next.state.theme, "edited");
  assert.equal(notices, 2);
  assert.equal(profile.state.theme, "first");
});
