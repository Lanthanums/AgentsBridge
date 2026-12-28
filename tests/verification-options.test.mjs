import assert from "node:assert/strict";
import test from "node:test";
import { verificationOptions } from "../scripts/verification-options.mjs";

test("verification options preserve suite defaults and the caller's agent order", () => {
  const defaults = ["kimi", "codex", "dsh"];
  assert.deepEqual(verificationOptions({ defaults }, []).selected, defaults);
  const options = verificationOptions({ defaults, allowFocus: true }, ["--agents=dsh,cursor", "--focus=cursor"]);
  assert.deepEqual(options, { selected: ["dsh", "cursor"], focus: "cursor", live: false });
  const allowed = ["claude", "codex"];
  assert.deepEqual(verificationOptions({ allowed }, []).selected, allowed);
  assert.deepEqual(verificationOptions({ allowed, allowLive: true }, ["--live", "--agents", "claude"]),
    { selected: ["claude"], live: true, focus: undefined });
  assert.throws(() => verificationOptions({ defaults }, ["--agents=claude"]));
  assert.throws(() => verificationOptions({ allowed }, ["--agents=kimi"]));
});

test("ambiguous or malformed verification flags cannot fall back to paid defaults", () => {
  for (const args of [
    ["--agent=dsh"], ["--agents"], ["--agents="], ["--agents=,"], ["--agents=dsh,"],
    ["--agents=dsh=extra"], ["--agents=dsh,dsh"], ["--agents=dsh", "--agents=kimi"],
    ["--focus=codex"], ["--focus="], ["--agents=dsh", "--focus=kimi"], ["--agents=constructor"],
    ["--agents=../unexpected"], ["dsh"], ["--live=false"],
  ]) assert.throws(() => verificationOptions({ defaults: ["dsh"], allowFocus: true, allowLive: true }, args),
    undefined, JSON.stringify(args));
  assert.throws(() => verificationOptions({}, ["--live"]));
  assert.throws(() => verificationOptions({}, ["--focus=kimi"]));
});

test("a validated selection is independent of mutable suite defaults and allowed lists", () => {
  const allowed = ["dsh", "kimi", "cursor"];
  const defaults = ["kimi", "dsh"];
  const chosen = verificationOptions({ allowed, defaults, allowFocus: true }, ["--focus=dsh"]);
  const all = verificationOptions({ allowed }, []);
  defaults[1] = "codex";
  allowed.splice(0, 3);
  assert.deepEqual(chosen.selected, ["kimi", "dsh"]);
  assert.equal(chosen.focus, "dsh");
  assert.deepEqual(all.selected, ["dsh", "kimi", "cursor"]);
  assert.throws(() => all.selected.push("codex"), TypeError);
  assert.throws(() => { chosen.selected[0] = "cursor"; }, TypeError);
  assert.throws(() => verificationOptions({ allowed: ["dsh"], defaults: ["kimi"] }, []));
  assert.throws(() => verificationOptions({ allowed: [] }, []));
});
