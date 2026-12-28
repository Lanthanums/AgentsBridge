import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { isJsonObject } from "../../src/bridge/json-object.mjs";
import { SmokeRpc } from "../../integration/smoke-rpc.mjs";
import { withAsyncCleanup } from "../../src/bridge/system-errors.mjs";

/** @param {NodeJS.ProcessEnv} source */
export async function testFilteredMcp(source) {
  // Reproduce the SDK's filtered environment. Inheriting a worker token
  // would exercise credential forwarding instead of process binding.
  const { FAKE_BIND_HOME, FAKE_BIND_RESULT } = source;
  assert.ok(FAKE_BIND_HOME && FAKE_BIND_RESULT, "Missing binding fixture paths");
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const key of ["PATH", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "SYSTEMROOT", "TEMP"]) {
    if (source[key]) env[key] = source[key];
  }
  env.AGENTSBRIDGE_HOME = FAKE_BIND_HOME;
  env.AGENTSBRIDGE_AGENT = "dsh";

  const client = new SmokeRpc(process.execPath, { env, strictJson: true });
  /** @param {string} method @param {object} [params] */
  const request = (method, params) => client.request(method, params, 20000);
  /** @param {string} name @param {object} [args] */
  const call = async (name, args = {}) => {
    const result = await request("tools/call", { name, arguments: args });
    assert.ok(isJsonObject(result) && Array.isArray(result.content));
    const [item] = result.content;
    assert.ok(isJsonObject(item) && typeof item.text === "string");
    if (result.isError) throw new Error(item.text);
    return JSON.parse(item.text);
  };
  return withAsyncCleanup(async () => {
    await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "filtered-env-test", version: "1" },
    });
    const list = await request("tools/list");
    assert.ok(isJsonObject(list) && Array.isArray(list.tools));
    const status = await call("mesh_status");
    const initial = await call("mesh_budget");
    const updated = await call("mesh_budget", {
      collab_id: "ignored-for-scoped-worker",
      budget: { max_rounds: initial.budget.max_rounds + 1 },
      reason: "Verify process-bound coordinator budget update",
    });
    await call("mesh_progress", { text: "FILTERED_ENV_BOUND" });
    writeFileSync(FAKE_BIND_RESULT, JSON.stringify({
      parent_pid: process.pid,
      mesh: status.mesh,
      create_exposed: list.tools.some(tool => tool.name === "mesh_create"),
      tool_names: list.tools.map(tool => tool.name),
      public_tool_fields: list.tools.every(
        tool => Object.keys(tool).join(",") === "name,description,inputSchema",
      ),
      routing_exposed: list.tools.find(tool => tool.name === "mesh_send")?.inputSchema.properties.to.enum.includes("auto"),
      budget: updated,
    }));
  }, () => client.destroy());
}
