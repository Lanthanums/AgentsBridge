import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { missingDocumentationLinks } from "./fixtures/manual-links.mjs";

const project = resolve(import.meta.dirname, "..");
const governance = join(project, "docs/governance");

test("local guide fragments must point to a heading in the selected manual", () => {
  const root = fixtureDirectory("ab-doc-links-");
  writeFileSync(join(root, "a.md"), [
    "# Start",
    "[same page](#start)",
    "[encoded](b.md#%E4%B8%AD%E6%96%87-api)",
    "[different manual](b.md#start)",
  ].join("\n"));
  writeFileSync(join(root, "b.md"), "## 中文 API\n[back](a.md#start)\n[old](#removed)\n");
  assert.deepEqual(missingDocumentationLinks(root, "a.md", (file) => existsSync(join(root, file))), [
    "a.md -> b.md#start", "b.md -> #removed",
  ]);
});

test("the development guide links to existing contracts, sources and tests", () => {
  const missing = missingDocumentationLinks(project, "docs/governance/README.md", (file) =>
    lstatSync(join(project, file), { throwIfNoEntry: false })?.isFile(),
  );
  assert.deepEqual(missing, []);
});

test("the development guide names available package scripts", () => {
  const guide = readFileSync(join(governance, "README.md"), "utf8");
  const { scripts } = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
  for (const [, command] of guide.matchAll(/`npm (run [^`]+|test)`/g)) {
    const name = command.split(/\s+/).find(arg => arg !== "run" && !arg.startsWith("-"));
    assert.ok(Object.hasOwn(scripts, name), "Missing npm script for " + command);
  }
});

test("the public 5.0 decision set has one status and verification notes for every item", () => {
  const manual = readFileSync(join(governance, "v5.md"), "utf8");
  const [table, notes] = manual.split(/^## 验证记录\s*$/m);
  assert.ok(notes, "Missing 5.0 verification notes");
  const rows = [...table.matchAll(/^\| (\d\d) \| [^|\r\n]+ \| [^|\r\n]+ \| 已验证 \|$/gm)].map(([, id]) => id);
  const expected = Array.from({ length: 22 }, (_, i) => String(i + 1).padStart(2, "0"));
  assert.deepEqual(rows.sort(), expected);
  const verified = new Set();
  for (const [, ids] of notes.matchAll(/^### (\d\d(?:、\d\d)*)　.+$/gm))
    for (const id of ids.split("、")) verified.add(id);
  assert.deepEqual([...verified].sort(), expected);
});

test("both quick starts and the dependency lock match the release version", () => {
  const manifest = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(project, "package-lock.json"), "utf8"));
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[""].version, manifest.version);
  for (const name of ["README.md", "README.en.md"]) {
    const manual = readFileSync(join(project, name), "utf8");
    assert.equal(manual.split(/\r?\n/)[0], "# AgentsBridge v" + manifest.version);
    assert.deepEqual(missingDocumentationLinks(project, name, (path) => existsSync(join(project, path))), []);
    assert.match(manual, /npm run prepare:electron[\r\n]+npm run build[\r\n]+npm run replay/);
  }
});
