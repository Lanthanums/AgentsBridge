import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildNative, nativeBuildInputs } from "../../scripts/build-native.mjs";
import { nativeFixtureSource } from "../../scripts/source-files.mjs";
import { nativeExecutable } from "../../src/bridge/native-helpers.mjs";
import { fixtureDirectory } from "./directory.mjs";

// Compile the real control flow with only its native declarations replaced.
// Never run a simulation that could still call a real Windows API.
export function buildNativeFixture(helper, afterDeclarations) {
  const input = nativeBuildInputs.find(entry => entry.helper === helper);
  assert.ok(input);
  const root = fixtureDirectory("ab-" + helper.name + "-");
  const source = readFileSync(new URL("../../" + input.path, import.meta.url), "utf8");
  const fixture = readFileSync(new URL("../../" + nativeFixtureSource(helper.name), import.meta.url), "utf8");
  const first = source.indexOf("[DllImport(");
  const last = source.indexOf(afterDeclarations, first);
  assert.ok(first > 0 && last > first);
  const program = source.slice(0, first) + fixture + source.slice(last);
  assert.doesNotMatch(program, /DllImport|kernel32|user32|winmm|\bextern\b/i);
  mkdirSync(join(root, "native"));
  for (const target of nativeBuildInputs) {
    const code = target === input ? program : "class Stub { static void Main() {} }";
    writeFileSync(join(root, target.path), code);
  }
  buildNative(root);
  return nativeExecutable(root, helper);
}
