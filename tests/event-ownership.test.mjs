import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { sourceModuleFiles } from "../scripts/source-files.mjs";
import { collaborationProjectionEventTypes } from "../src/bridge/collaboration-events.mjs";
import { commandEventTypes } from "../src/bridge/command-events.mjs";
import { messageEvents } from "../src/bridge/message-events.mjs";

test("each shared event name has one production literal in its bridge owner", () => {
  // Acceptance fixtures deliberately exercise the wire strings independently.
  const types = [
    ...collaborationProjectionEventTypes,
    ...commandEventTypes,
    ...Object.values(messageEvents),
    "metric.first_event", "process.started", "project.registered", "ui.closed",
  ];
  const locations = new Map(types.map((type) => [type, []]));
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  for (const file of sourceModuleFiles(root)) {
    const path = relative(root, file);
    const source = ts.createSourceFile(path, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
    function visit(node) {
      if (ts.isStringLiteralLike(node) && locations.has(node.text)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        locations.get(node.text).push(`${path.split(sep).join("/")}:${line + 1}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  const duplicateOrMissing = [...locations].filter(([, sites]) =>
    sites.length !== 1 || !sites[0].startsWith("bridge/"),
  );
  assert.deepEqual(duplicateOrMissing, []);
});
