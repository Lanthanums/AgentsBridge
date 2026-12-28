import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { eventSchemaVersion } from "../src/bridge/event-envelope.mjs";
import { Journal } from "../src/bridge/journal.mjs";

const schema = JSON.parse(
  readFileSync(new URL("../docs/event-schema.json", import.meta.url), "utf8"),
);

test("the event schema matches both scoped and global journal records", () => {
  const home = fixtureDirectory("ab-envelope-");
  const collaboration = {
    id: "collaboration",
    project_id: "project",
    epoch: 3,
  };
  {
    using journal = new Journal(home);
    journal.append(
      "bridge.reloading",
      null,
      { preserve: true },
      { id: "global" },
    );
    journal.append(
      "project.registered",
      null,
      {},
      {
        id: "project",
        epoch: 0,
      },
    );
    journal.append(
      "task.queued",
      collaboration,
      {},
      {
        id: "scoped",
        task_id: "task",
        agent: "kimi",
      },
    );
  }
  const [global, project, scoped] = readFileSync(
    join(home, "events.jsonl"),
    "utf8",
  )
    .trimEnd()
    .split("\n")
    .map(JSON.parse);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.if, {
    properties: { collab_id: { type: "string" } },
  });
  assert.deepEqual(schema.then, { required: ["epoch"] });
  assert.equal(Object.hasOwn(schema, "else"), false);
  assert.deepEqual(Object.keys(global), schema.required);
  assert.deepEqual(Object.keys(project), Object.keys(schema.properties));
  assert.deepEqual(Object.keys(scoped), Object.keys(schema.properties));
  assert.equal(eventSchemaVersion, schema.properties.schema_version.const);
  for (const event of [global, project, scoped]) {
    assert.equal(event.schema_version, eventSchemaVersion);
    assert.equal(new Date(event.time).toISOString(), event.time);
  }
  assert.deepEqual([global.seq, project.seq, scoped.seq], [1, 2, 3]);
  assert.equal(global.collab_id, null);
  assert.equal(global.project_id, null);
  assert.equal(project.collab_id, null);
  assert.equal(project.epoch, 0);
  assert.equal(scoped.collab_id, collaboration.id);
  assert.equal(scoped.project_id, collaboration.project_id);
  assert.equal(scoped.epoch, 3);
  assert.equal(scoped.task_id, "task");
  assert.equal(scoped.agent, "kimi");
});
