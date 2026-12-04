import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { floaterSize, noteSize } from "../src/desktop/window.mjs";
import { openWindowProfile } from "../src/desktop/window-profile.mjs";

test("the window profile preserves legacy positions and migrates floater size", () => {
  const home = mkdtempSync(join(tmpdir(), "ab-window-profile-"));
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
  const home = mkdtempSync(join(tmpdir(), "ab-window-malformed-"));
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
  const home = mkdtempSync(join(tmpdir(), "ab-window-save-"));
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

test("docked preview and collapse reuse an identical persisted profile", (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-window-preview-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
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

test("an unchanged commit repairs a missing or replaced profile", (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-window-repair-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "window.json");
  const profile = openWindowProfile(home);
  const mode = { floating: false, docked: false };
  const bounds = { x: 10, y: 20, ...noteSize };
  profile.commit(bounds, mode);
  const expected = readFileSync(path, "utf8");

  unlinkSync(path);
  profile.commit(bounds, mode);
  assert.equal(readFileSync(path, "utf8"), expected);
  writeFileSync(path, "broken");
  profile.commit(bounds, mode);
  assert.equal(readFileSync(path, "utf8"), expected);
});

test("an unchanged commit repairs recoverable invalid UTF-8 in saved preferences", (t) => {
  const home = mkdtempSync(join(tmpdir(), "ab-window-encoding-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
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
