import test from "node:test";
import assert from "node:assert/strict";
import { TaskCommands } from "../src/bridge/task-commands.mjs";

test("sparse commands retain only the fields published to history and own their structured output", () => {
  const commands = new TaskCommands();
  const payload = {
    toolCallId: "id",
    title: "run",
    rawInput: { internal: "provider request" },
    content: { diagnostic: true },
    status: "in_progress",
    output: [{ text: "first" }],
  };
  commands.observe(payload, "first-at");
  payload.output[0].text = "mutated after delivery";
  const { type, data } = commands.observe({ toolCallId: "id", status: "completed" }, "next-at");
  assert.equal(type, "command.completed");
  assert.deepEqual(data.output, [{ text: "first" }]);
  assert.equal(data.command, "run");
  assert.equal(data.started_at, "first-at");
  assert.equal(Object.hasOwn(data, "rawInput"), false);
  assert.equal(Object.hasOwn(data, "content"), false);
});

test("command patches distinguish missing, cleared and falsy native fields", () => {
  const commands = new TaskCommands();
  const observe = (fields) => commands.observe({ id: "item", ...fields }, "now").data;
  observe({ command: "command", status: "in_progress", exit_code: 3, output: "existing" });
  const sparse = observe({ command: "", title: "changed", status: undefined, exit_code: undefined, output: undefined });
  assert.equal(sparse.command, "command");
  assert.equal(sparse.exit_code, 3);
  assert.equal(sparse.output, "existing");
  assert.equal(sparse.status, "in_progress");
  for (const output of [null, 0, false, ""]) {
    const patch = observe({ exit_code: null, output, status: "failed" });
    assert.equal(patch.exit_code, null);
    assert.equal(patch.output, output);
    assert.equal(observe({}).output, output);
  }
});

test("unrepresentable live tool ids fail before they can update previous output", () => {
  const commands = new TaskCommands();
  commands.observe({ id: "tool", command: "unchanged", status: "in_progress" }, "time");
  for (const id of [{ toString: false }, [{ toString: null }]]) {
    assert.throws(() => commands.observe({ id, output: "other" }, "later"), TypeError);
    assert.throws(() => commands.appendOutput(id, "other"), TypeError);
  }
  const { data } = commands.observe({ id: "tool", status: "completed" }, "end");
  assert.equal(data.command, "unchanged");
  assert.equal(data.output, undefined);
});
