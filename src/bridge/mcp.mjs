import readline from "node:readline";
import { isDirectRun } from "./entrypoint.mjs";
import { callEndpoint, ensureBridge, inheritedEndpoint } from "./client.mjs";
import { isJsonObject } from "./json-object.mjs";
import { asError } from "./system-errors.mjs";
import { randomUUID } from "node:crypto";
import { executionFields, workerKinds } from "./agents.mjs";
import { applicationVersion } from "./version.mjs";
import { budgetLimitProperties, budgetProfiles } from "./budget.mjs";
import { googleCollaborationRules } from "./planning.mjs";
import { routingProperties } from "./routing.mjs";

// Only the RPC closure keeps the endpoint credential. Presentation and
// dispatch share one identity for the lifetime of this stdio connection.
async function connectMesh() {
  const actor = process.env.AGENTSBRIDGE_AGENT || "codex";
  const explicit = inheritedEndpoint();
  // SDKs can strip inherited env. Keep only the process grant after ancestry lookup.
  const binding = explicit ? null : await (await ensureBridge()).scopeForProcess(actor);
  const ep = binding ?? explicit;
  const collabId = binding?.collab_id || process.env.AGENTSBRIDGE_COLLAB_ID;
  const rawEpoch = process.env.AGENTSBRIDGE_EPOCH;
  const epoch = binding?.epoch ?? Number(rawEpoch);
  const depth = binding?.delegate_depth ?? Number(process.env.MESH_DEPTH || 0);

  const scope = ep ? { collab_id: collabId, epoch } : null;
  const mesh = Object.freeze({
    actor,
    binding: binding ? "process" : ep ? "explicit" : "unmanaged",
    collab_id: collabId || null,
    epoch: binding?.epoch != null || rawEpoch ? epoch : null,
    delegate_depth: depth,
  });

  /** @param {string} method @param {Arguments} params */
  async function rpc(method, params) {
    if (ep) return callEndpoint(ep, method, params);
    return (await ensureBridge()).call(method, params);
  }
  return { mesh, scope, rpc };
}

/**
 * @template {Record<string, object>} P
 * @param {P} properties
 * @param {Array<keyof P>} [required]
 */
const schema = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const str = { type: "string" },
  num = { type: "number" };
const common = { collab_id: str, epoch: { type: "integer" } };
const executionSchema = schema(
  Object.fromEntries(executionFields.map((field) => [field, str])),
);
const profileSchema = { enum: Object.keys(budgetProfiles) };
const budgetSchema = schema(budgetLimitProperties);

/**
 * @typedef {Awaited<ReturnType<typeof connectMesh>>["mesh"]} MeshIdentity
 * @typedef {Record<string, unknown>} Arguments
 * @typedef {{
 *   name: `mesh_${string}`, method: string, ownerOnly?: boolean,
 *   description: string, inputSchema: ReturnType<typeof schema>,
 *   actorField?: string, prepare?(params: Arguments, identity: MeshIdentity): void,
 *   present?(result: unknown, identity: MeshIdentity): unknown
 * }} Tool
 */

/** @satisfies {readonly Tool[]} */
const contract = /** @type {const} */ ([
  {
    name: "mesh_create",
    method: "create",
    ownerOnly: true,
    actorField: "coordinator",
    description:
      "Start a new Collaboration with a self-contained goal. Reuse request_id only to recover the same creation. Review defaults to the user. Only specify a reviewer agent when authorized to delegate review. New collaborations always create fresh CLI sessions. Optional upstream is a terminal collaboration handoff. For restricted historical rounds preview it first and supply upstream_sha256. " +
      googleCollaborationRules,
    inputSchema: schema(
      {
        request_id: str,
        project_id: str,
        cwd: str,
        title: str,
        goal: str,
        participants: { type: "array", items: str },
        reviewer: { enum: ["user", ...workerKinds], default: "user" },
        upstream: str,
        upstream_sha256: str,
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
    actorField: "from",
    prepare(params, identity) {
      params.type = undefined;
      params.retry_of = undefined;
      params.id ??= randomUUID();
      params.delegate_depth = identity.delegate_depth + 1;
      if (params.to === identity.actor) throw new Error("SELF_DELEGATION");
    },
    description:
      "Asynchronously deliver a request. Explicit to preserves manual choice; to=auto requires routing and selects a compatible worker using task kind, complexity and availability. For 3D, specify concrete acceptance criteria to opt into Kimi. Classify as bulk_low_risk only for large repetitive low-requirement batches. Auto cannot override execution. Returns task_id immediately; check/wait with short waits. Never delegate to yourself.",
    inputSchema: schema(
      {
        ...common,
        from: str,
        to: { enum: [...workerKinds, "auto"] },
        routing: schema(routingProperties, ["kind", "complexity"]),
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
    actorField: "actor",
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
      "Declare a workspace file. Supply a fresh request_id per delivery and reuse it for retries. The bridge records its hash and repairs a pending manifest automatically.",
    inputSchema: schema(
      {
        ...common,
        task_id: str,
        path: str,
        request_id: str,
        summary: str,
        shared: { type: "boolean" },
      },
      ["task_id", "path"],
    ),
  },
  {
    name: "mesh_progress",
    method: "progress",
    actorField: "agent",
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
          items: schema({ path: str, sha256: str }, ["path", "sha256"]),
        },
      },
      ["summary"],
    ),
  },
  {
    name: "mesh_review",
    method: "review",
    actorField: "reviewer",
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
    present(result, mesh) {
      if (!isJsonObject(result)) throw new Error("INVALID_MCP_STATUS");
      return { ...result, mesh };
    },
    description: "Read bridge and local CLI availability. No model calls.",
    inputSchema: schema({}),
  },
]);
/** @typedef {typeof contract[number]} AdvertisedTool */

/** @typedef {string | number | null} RequestId */
/** @param {RequestId} id @param {{ result: unknown } | { error: { code: number, message: string } }} reply */
function send(id, reply) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...reply }) + "\n");
}

// Walk the advertised schema only. Do not inspect arbitrary nested values or
// echo their contents. Type and business validation stay with the existing RPC.
/** @param {unknown} value @param {unknown} spec @param {string} [path] @returns {string | undefined} */
function undeclaredArgument(value, spec, path = "") {
  if (!isJsonObject(spec)) return;
  if (spec.type === "array" && Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const extra = undeclaredArgument(value[i], spec.items, `${path}[${i}]`);
      if (extra) return extra;
    }
  }
  if (!isJsonObject(value) || !isJsonObject(spec.properties)) return;
  for (const key of Object.keys(value)) {
    const field = /^[a-zA-Z0-9_-]{1,64}$/.test(key) ? key : "<field>";
    const child = path ? `${path}.${field}` : field;
    if (!Object.hasOwn(spec.properties, key)) {
      if (spec.additionalProperties === false) return child;
      continue;
    }
    const extra = undeclaredArgument(value[key], spec.properties[key], child);
    if (extra) return extra;
  }
  return undefined;
}

async function serve() {
  const version = applicationVersion();
  const { mesh, scope, rpc } = await connectMesh();
  /** @type {Map<string, Tool>} */
  const available = new Map();
  for (const tool of contract) {
    if (scope && "ownerOnly" in tool && tool.ownerOnly) continue;
    available.set(tool.name, tool);
  }
  const visible = [...available.values()].map(
    ({ name, description, inputSchema }) => ({ name, description, inputSchema }),
  );

  /** @param {unknown} params */
  async function callTool(params) {
    if (!isJsonObject(params) || typeof params.name !== "string")
      throw new Error("Invalid tool parameters");
    const tool = available.get(params.name);
    if (!tool) throw new Error("Unknown tool");
    if (params.arguments != null && !isJsonObject(params.arguments))
      throw new Error("Invalid tool arguments");
    const extra = undeclaredArgument(params.arguments, tool.inputSchema);
    const issue = extra && `UNDECLARED_ARGUMENT: ${tool.name}.${extra}`;
    if (issue && !/^5\.0\./.test(version)) throw new Error(issue);
    /** @type {Arguments} */
    const args = { ...params.arguments, ...scope };
    if (tool.actorField) args[tool.actorField] = mesh.actor;
    tool.prepare?.(args, mesh);
    const result = await rpc(tool.method, args);
    const payload = tool.present ? tool.present(result, mesh) : result;
    const content = [{ type: "text", text: JSON.stringify(payload) }];
    if (issue) content.push({ type: "text", text: issue + ". Remove this field before 5.1." });
    return { content };
  }

  /** @param {unknown} frame */
  async function handle(frame) {
    const invalid = { error: { code: -32600, message: "Invalid Request" } };
    if (!isJsonObject(frame)) return send(null, invalid);
    const { id, method, params } = frame;
    if (id === undefined) return; // Notifications have no reply or tool side effect.
    if (id !== null && typeof id !== "string" && !(typeof id === "number" && Number.isFinite(id)))
      return send(null, invalid);
    if (typeof method !== "string") return send(id, invalid);
    try {
      if (method === "initialize")
        return send(id, {
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: {
              name: "agentsbridge-mesh",
              version,
            },
          },
        });
      if (method === "ping") return send(id, { result: {} });
      if (method === "tools/list") return send(id, { result: { tools: visible } });
      if (method !== "tools/call")
        return send(id, { error: { code: -32601, message: "Unknown method" } });

      send(id, { result: await callTool(params) });
    } catch (error) {
      const text = asError(error, "MCP_TOOL_FAILED").message;
      send(id, { result: { isError: true, content: [{ type: "text", text }] } });
    }
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    try {
      void handle(JSON.parse(line));
    } catch {
      send(null, { error: { code: -32700, message: "Invalid JSON" } });
    }
  });
}

if (isDirectRun(import.meta)) await serve();
