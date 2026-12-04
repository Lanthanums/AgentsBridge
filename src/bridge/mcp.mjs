import readline from "node:readline";
import { callEndpoint, ensureBridge } from "./client.mjs";
import { randomUUID } from "node:crypto";
import { workerKinds } from "./agents.mjs";
import { readAppManifest } from "./version.mjs";
import { budgetLimitProperties, budgetProfiles } from "./budget.mjs";
import {
  complexities,
  googleCollaborationRules,
  workKinds,
} from "./planning.mjs";
const actor = process.env.AGENTSBRIDGE_AGENT || "codex";
let scoped = Boolean(
    process.env.AGENTSBRIDGE_URL && process.env.AGENTSBRIDGE_TOKEN,
  ),
  binding = null;
let ep;
if (scoped)
  ep = {
    url: process.env.AGENTSBRIDGE_URL,
    token: process.env.AGENTSBRIDGE_TOKEN,
  };
else {
  const bridge = await ensureBridge();
  // Some SDKs intentionally strip custom inherited env. Resolve the actual CLI
  // ancestry through the owner's local API, then immediately discard owner authority.
  binding = await bridge.call("scopeForProcess", {
    pid: process.ppid,
    agent: actor,
  });
  if (binding) {
    ep = { url: binding.url, token: binding.token };
    scoped = true;
  }
}
async function rpc(method, params = {}) {
  if (scoped) return callEndpoint(ep, method, params);
  return (await ensureBridge()).call(method, params);
}
const schema = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const str = { type: "string" },
  num = { type: "number" };
const common = { collab_id: str, epoch: { type: "integer" } };
const executionSchema = schema({ model: str, reasoning_effort: str });
const profileSchema = { enum: Object.keys(budgetProfiles) };
const budgetSchema = schema(budgetLimitProperties);
const contract = [
  {
    name: "mesh_create",
    method: "create",
    ownerOnly: true,
    prepare(params) {
      params.coordinator = actor;
    },
    description:
      "Start a new Collaboration with a self-contained goal. New collaborations always create fresh CLI sessions. Optional upstream is a terminal collaboration handoff. " +
      googleCollaborationRules,
    inputSchema: schema(
      {
        project_id: str,
        cwd: str,
        title: str,
        goal: str,
        participants: { type: "array", items: str },
        upstream: str,
        budget_profile: profileSchema,
        budget: budgetSchema,
        execution: schema(
          Object.fromEntries(
            workerKinds.map((k) => [k, executionSchema]),
          ),
        ),
      },
      ["cwd", "goal"],
    ),
  },
  {
    name: "mesh_send",
    method: "send",
    prepare(params) {
      params.from = actor;
      params.type = undefined;
      params.retry_of = undefined;
      params.id ??= randomUUID();
      params.delegate_depth =
        (binding?.delegate_depth ?? Number(process.env.MESH_DEPTH || 0)) + 1;
      if (params.to === actor) throw new Error("SELF_DELEGATION");
    },
    description:
      "Asynchronously deliver a request. Explicit to preserves manual choice; to=auto requires routing and selects a compatible worker using task kind, complexity and availability. For 3D, specify concrete acceptance criteria to opt into Kimi. Classify as bulk_low_risk only for large repetitive low-requirement batches. Auto cannot override execution. Returns task_id immediately; check/wait with short waits. Never delegate to yourself.",
    inputSchema: schema(
      {
        ...common,
        from: str,
        to: { enum: [...workerKinds, "auto"] },
        routing: schema({
          kind: { enum: workKinds },
          complexity: { enum: complexities },
          acceptance: str,
        }, ["kind", "complexity"]),
        body: str,
        id: str,
        write_scope: { type: "array", items: str },
        execution: executionSchema,
      },
      ["to", "body"],
    ),
  },
  {
    name: "mesh_budget",
    method: "planBudget",
    prepare(params) {
      params.actor = actor;
    },
    description:
      "Inspect collaboration budget, used request rounds and reported usage. Only the coordinator can raise limits with a profile or absolute budget caps and a reason. Plan from task complexity, fan-out and retries; raise only as needed. Does not reset usage, stop tasks, or change depth. Presets and hard ceilings are returned.",
    inputSchema: schema({ ...common, profile: profileSchema, budget: budgetSchema, reason: str }),
  },
  {
    name: "mesh_models",
    method: "modelOptions",
    description:
      "Read actual CLI model and reasoning options without running a model turn. The collaboration coordinator selects execution options in mesh_create or mesh_send. Unsupported choices fail explicitly.",
    inputSchema: schema(
      {
        to: { enum: workerKinds },
        cwd: str,
        model: str,
      },
      ["to"],
    ),
  },
  {
    name: "mesh_check",
    method: "check",
    description: "Check the status and result reference for one task.",
    inputSchema: schema({ task_id: str }, ["task_id"]),
  },
  {
    name: "mesh_wait",
    method: "wait",
    description:
      "Wait at most ten seconds for a task. Does not terminate or restart a working CLI.",
    inputSchema: schema({ task_id: str, ms: num }, ["task_id"]),
  },
  {
    name: "mesh_deliver",
    method: "deliver",
    description:
      "Declare a workspace file; bridge computes hash and manifest. Content stays on disk.",
    inputSchema: schema(
      {
        ...common,
        task_id: str,
        path: str,
        summary: str,
        shared: { type: "boolean" },
      },
      ["task_id", "path"],
    ),
  },
  {
    name: "mesh_progress",
    method: "progress",
    prepare(params) {
      params.agent = actor;
    },
    description:
      "Optional self-reported progress; UI distinguishes it from observed CLI activity.",
    inputSchema: schema({ ...common, task_id: str, text: str }, ["text"]),
  },
  {
    name: "mesh_decision",
    method: "decision",
    description: "Record a key decision for the eventual handoff.",
    inputSchema: schema({ ...common, text: str }, ["text"]),
  },
  {
    name: "mesh_complete",
    method: "complete",
    description:
      "In a managed worker turn, report completion of your own task. The bridge confirms it when your CLI turn returns successfully. An unmanaged coordinator can submit the whole collaboration for review once all assigned work has succeeded. Files are optional and must already be delivered and hashed if referenced.",
    inputSchema: schema(
      {
        ...common,
        summary: str,
        artifacts: {
          type: "array",
          items: {
            type: "object",
            properties: { path: str, sha256: str },
            required: ["path", "sha256"],
          },
        },
      },
      ["summary"],
    ),
  },
  {
    name: "mesh_review",
    method: "review",
    prepare(params) {
      params.reviewer = actor;
    },
    description:
      "Only the designated reviewer agent may accept or reject submitted work after verifying it. User control uses the local API directly.",
    inputSchema: schema(
      { ...common, accept: { type: "boolean" }, feedback: str },
      ["accept"],
    ),
  },
  {
    name: "mesh_status",
    method: "capabilities",
    present(result) {
      result.mesh = {
        actor,
        binding: binding ? "process" : scoped ? "explicit" : "unmanaged",
        collab_id:
          binding?.collab_id || process.env.AGENTSBRIDGE_COLLAB_ID || null,
        epoch:
          binding?.epoch ??
          (process.env.AGENTSBRIDGE_EPOCH
            ? Number(process.env.AGENTSBRIDGE_EPOCH)
            : null),
        delegate_depth:
          binding?.delegate_depth ?? Number(process.env.MESH_DEPTH || 0),
      };
    },
    description: "Read bridge and local CLI availability. No model calls.",
    inputSchema: schema({}),
  },
];
const available = new Map(
  contract
    .filter((tool) => !scoped || !tool.ownerOnly)
    .map((tool) => [tool.name, tool]),
);
const visible = [...available.values()].map(
  ({ name, description, inputSchema }) => ({ name, description, inputSchema }),
);
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
async function handle(m) {
  if (m.id === undefined) return;
  try {
    if (m.method === "initialize")
      return send({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: {
            name: "agentsbridge-mesh",
            version: readAppManifest().version,
          },
        },
      });
    if (m.method === "ping")
      return send({ jsonrpc: "2.0", id: m.id, result: {} });
    if (m.method === "tools/list")
      return send({ jsonrpc: "2.0", id: m.id, result: { tools: visible } });
    if (m.method !== "tools/call")
      return send({
        jsonrpc: "2.0",
        id: m.id,
        error: { code: -32601, message: "Unknown method" },
      });
    const tool = available.get(m.params.name);
    if (!tool) throw new Error("Unknown tool");
    const p = { ...(m.params.arguments || {}) };
    if (scoped) {
      p.collab_id = binding?.collab_id || process.env.AGENTSBRIDGE_COLLAB_ID;
      p.epoch = binding?.epoch ?? Number(process.env.AGENTSBRIDGE_EPOCH);
    }
    tool.prepare?.(p);
    const result = await rpc(tool.method, p);
    tool.present?.(result);
    send({
      jsonrpc: "2.0",
      id: m.id,
      result: { content: [{ type: "text", text: JSON.stringify(result) }] },
    });
  } catch (error) {
    send({
      jsonrpc: "2.0",
      id: m.id,
      result: {
        isError: true,
        content: [{ type: "text", text: error.message }],
      },
    });
  }
}
const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});
rl.on("line", (line) => {
  try {
    void handle(JSON.parse(line));
  } catch {
    send({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Invalid JSON" },
    });
  }
});
