import { errorMessage, errorStack, redactTokens } from "../src/bridge/system-errors.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { childEnvironment } from "../src/bridge/launch-environment.mjs";
import { endpoint, inheritedEndpoint } from "../src/bridge/client.mjs";

/** @param {readonly string[]} args @returns {SessionMode | "auto" | "help"} */
export function parseSmokeMode(args) {
  /** @type {string | undefined} */
  let mode = "auto";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--mode") mode = args[++i];
    else if (arg?.startsWith("--mode=")) mode = arg.slice("--mode=".length);
    else throw new Error("Unknown argument: " + arg);
  }
  if (mode !== "auto" && mode !== "scoped" && mode !== "unmanaged")
    throw new Error("Invalid --mode: " + mode);
  return mode;
}

// DSH and Cursor emulate a fresh CLI, including the possibility of binding
// through a managed parent process even in unmanaged mode.
/** @param {"dsh" | "cursor"} actor @param {SessionMode | "auto"} requestedMode */
export function freshSession(actor, requestedMode) {
  let descriptor;
  try {
    descriptor = endpoint();
  } catch {
    if (requestedMode === "scoped")
      throw new Error("Scoped mode needs a readable endpoint.json.");
  }
  const grant = requestedMode === "unmanaged" ? undefined : descriptor;
  /** @type {SessionMode} */
  const mode = grant ? "scoped" : "unmanaged";
  const env = childEnvironment({
    AGENTSBRIDGE_AGENT: actor,
    AGENTSBRIDGE_URL: grant?.url,
    AGENTSBRIDGE_TOKEN: grant?.token,
    AGENTSBRIDGE_COLLAB_ID: undefined,
    AGENTSBRIDGE_EPOCH: undefined,
  });
  return { mode, env, token: descriptor?.token };
}

// Both probes keep an inherited session. Only Kimi requires a running endpoint.
/** @param {"kimi" | "codex"} actor */
export function existingSessionEnvironment(actor) {
  const grant = inheritedEndpoint() ?? (actor === "kimi" ? endpoint() : null);
  return childEnvironment({
    AGENTSBRIDGE_AGENT: actor,
    AGENTSBRIDGE_URL: grant?.url,
    AGENTSBRIDGE_TOKEN: grant?.token,
  });
}

// Mask each report string before rendering. Replacing text in the final JSON
// could corrupt keys, escapes or the shape consumed by the calling CLI.
/** @param {string} [endpointToken] */
export function outputFilter(endpointToken) {
  const inherited = process.env.AGENTSBRIDGE_TOKEN;
  /** @type {string | undefined} */
  let current;
  try {
    // An unmanaged child may have discovered or started another bridge.
    current = endpoint().token;
  } catch {
    // Diagnostics must work even without a readable endpoint.
  }
  /** @param {unknown} value */
  return (value) => {
    const text = typeof value === "string" ? value : errorMessage(value) ?? "MCP smoke failed.";
    return redactTokens(text, inherited, endpointToken, current)
      .replace(/(Bearer\s+|(?:token|secret|password)["']?\s*[:=]\s*)(?:"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|[^\s"',}]+)/gi, "$1[redacted]");
  };
}

/** @param {object} report @param {string} [token] */
export function printReport(report, token) {
  const filter = outputFilter(token);
  console.log(JSON.stringify(report, (_key, value) => typeof value === "string" ? filter(value) : value, 2));
}

/**
 * @param {unknown} error
 * @param {{stderr: readonly string[]} | null} [client]
 * @param {string} [token]
 * @param {"Kimi" | "Cursor"} [agentName]
 */
export function reportFailure(error, client, token, agentName) {
  const filter = outputFilter(token);
  console.error(filter(errorStack(error) ?? error));
  const stderr = client?.stderr;
  if (stderr?.length) console.error(filter(stderr.slice(-20).join("\n").trim()));
  if (agentName) console.error("降级行为：MCP 连接或请求失败不会阻断 " + agentName +
    " CLI、JSONL CLI 观察或原生事件流；任务回复仍经 adapter 到达，产物声明与 review 可改用本地应用/API。失败请求不会被静默重试或视为成功交付。");
  process.exitCode = 1;
}

// Minimum supported v2 contracts, independent of the current server's
// advertised list. Additive tools are reported, never treated as failures.
const baseTools = ["mesh_send", "mesh_check", "mesh_deliver", "mesh_progress", "mesh_complete"];
const managedTools = [...baseTools, "mesh_wait", "mesh_decision", "mesh_status"];
const reviewerTools = [...managedTools, "mesh_review"];

/** @typedef {"dsh" | "cursor" | "kimi" | "codex"} SmokeActor */
/** @typedef {"scoped" | "unmanaged"} SessionMode */

/** @param {unknown} value @param {SmokeActor} actor */
function parseInitialization(value, actor) {
  if (!isJsonObject(value)) throw new Error("Invalid initialize reply.");
  const { protocolVersion, serverInfo } = value;
  if ((protocolVersion !== undefined || actor === "dsh") &&
      (typeof protocolVersion !== "string" || !protocolVersion.trim()))
    throw new Error("initialize reply has no protocolVersion");
  if (actor === "codex" && serverInfo === undefined) return { protocolVersion };
  if (!isJsonObject(serverInfo) || typeof serverInfo.name !== "string" ||
      (actor !== "codex" && serverInfo.name !== "agentsbridge-mesh"))
    throw new Error("Unexpected MCP server identity.");
  const { name, version } = serverInfo;
  if (version !== undefined && typeof version !== "string")
    throw new Error("Invalid MCP server version.");
  return { protocolVersion, serverInfo: { name, version } };
}

/** @param {unknown} listed @returns {string[]} */
function toolNames(listed) {
  if (!isJsonObject(listed) || !Array.isArray(listed.tools))
    throw new Error("Invalid MCP tools list.");
  return listed.tools.map((tool) => {
    if (!isJsonObject(tool) || typeof tool.name !== "string" || !tool.name.trim())
      throw new Error("Invalid MCP tool name.");
    return tool.name;
  });
}

// Only these fields are public in mesh_status.mesh. Extra provider metadata
// must not pass through the CLI report.
/** @param {unknown} value */
function publicBinding(value) {
  if (value == null) return null;
  if (!isJsonObject(value)) throw new Error("Invalid mesh_status binding.");
  const { actor, binding, collab_id, epoch, delegate_depth } = value;
  if ((actor != null && typeof actor !== "string") || (binding != null && typeof binding !== "string") ||
      (collab_id != null && typeof collab_id !== "string") ||
      (epoch != null && (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0)) ||
      (delegate_depth != null && (typeof delegate_depth !== "number" ||
        !Number.isSafeInteger(delegate_depth) || delegate_depth < 0)))
    throw new Error("Invalid mesh_status binding.");
  return { actor, binding, collab_id, epoch, delegate_depth };
}

/** @param {unknown} called */
function statusContent(called) {
  if (!isJsonObject(called) || (called.isError !== undefined && typeof called.isError !== "boolean"))
    throw new Error("Invalid mesh_status reply.");
  const items = Array.isArray(called.content) ? called.content.filter(isJsonObject) : [];
  if (called.isError) {
    const message = items.map(item => typeof item.text === "string" ? item.text : "").join("\n");
    throw new Error(message.trim() ? message : "mesh_status failed.");
  }
  return items;
}

/** @param {ReturnType<typeof statusContent>} items @param {SmokeActor} actor @param {boolean} requireProcessBinding */
function parseStatus(items, actor, requireProcessBinding) {
  const text = items.find(item => item.type === "text")?.text;
  if (typeof text !== "string") throw new Error("mesh_status returned no text content.");
  /** @type {unknown} */
  let status;
  try {
    status = JSON.parse(text);
  } catch {
    throw new Error("mesh_status returned invalid JSON.");
  }
  if (!isJsonObject(status)) throw new Error("mesh_status returned a non-object payload.");
  const mesh = publicBinding(status.mesh);
  if (requireProcessBinding && mesh?.binding !== "process")
    throw new Error("Filtered MCP did not prove process-based scope binding.");
  const current = status[actor];
  if ((actor === "kimi" || actor === "cursor") &&
      (!isJsonObject(current) || typeof current.available !== "boolean")) {
    const label = actor === "kimi" ? "Kimi" : "Cursor";
    throw new Error("mesh_status did not return " + label + " CLI availability.");
  }
  const registered = [], available = [];
  for (const [name, value] of Object.entries(status)) {
    if (!isJsonObject(value)) continue;
    // DSH lists every object entry. Cursor lists only CLI availability records.
    if (actor === "dsh" || typeof value.available === "boolean") registered.push(name);
    if (value.available === true) available.push(name);
  }
  return { mesh, registered, available, actorAvailable: available.includes(actor) };
}

/**
 * @typedef {Pick<import("./smoke-rpc.mjs").SmokeRpc, "request" | "notify" | "destroy">} SmokeClient
 * @typedef {ReturnType<typeof parseInitialization>} Initialization
 * @typedef {{mode?: SessionMode, onInitialized?(reply: Initialization): void,
 *   onTools?(names: readonly string[], extra: readonly string[]): void}} Progress
 * @typedef {{ initialized: Initialization, names: string[] }} TransportReport
 */
/**
 * @overload
 * @param {SmokeClient} client
 * @param {"codex"} actor
 * @returns {Promise<TransportReport>}
 */
/**
 * @overload
 * @param {SmokeClient} client
 * @param {Exclude<SmokeActor, "codex">} actor
 * @param {Progress} [options]
 * @returns {Promise<TransportReport & { extra: string[], status: ReturnType<typeof parseStatus> }>}
 */
/**
 * @param {SmokeClient} client
 * @param {SmokeActor} actor
 * @param {Progress} [options]
 */
export async function inspectMesh(client, actor, { mode, onInitialized, onTools } = {}) {
  const codex = actor === "codex";
  const reviewer = actor === "dsh" || actor === "cursor";
  const clientInfo = codex
    ? { name: "codex-harness-smoke", version: "1.0" }
    : { name: "agentsbridge-" + actor + "-smoke", version: "1.0.0" };
  let stage = "initialize";
  let failure;
  try {
    const initialized = parseInitialization(await client.request("initialize", {
      protocolVersion: "2024-11-05", capabilities: {}, clientInfo,
    }, 30000), actor);
    onInitialized?.(structuredClone(initialized));
    await client.notify("notifications/initialized", {});

    stage = "tools/list";
    const listed = await client.request("tools/list", {}, reviewer ? 10000 : 30000);
    const names = toolNames(listed);
    const expected = reviewer ? reviewerTools : codex ? baseTools : managedTools;
    const missing = expected.filter(name => !names.includes(name));
    if (missing.length) throw new Error("Missing contract tools: " + missing.join(", "));
    const owner = names.includes("mesh_create");
    if ((mode === "scoped" || actor === "kimi") && owner)
      throw new Error("Scoped MCP unexpectedly exposed mesh_create.");
    const extra = names.filter(name => name !== "mesh_create" && !expected.includes(name));
    onTools?.(names.slice(), extra.slice());

    stage = "mesh_status";
    const called = await client.request("tools/call", { name: "mesh_status", arguments: {} }, reviewer ? 15000 : 30000);
    const items = statusContent(called);
    // Codex checks transport success only. Its report contains no CLI inventory.
    if (codex) return { initialized, names };
    const status = parseStatus(items, actor, mode === "unmanaged" && !owner);
    return { initialized, names, extra, status };
  } catch (error) {
    failure = new Error("[" + stage + "] " + (errorMessage(error) || "MCP request failed"), { cause: error });
    throw failure;
  } finally {
    try {
      await client.destroy();
    } catch (error) {
      const cleanup = new Error("[cleanup] " + (errorMessage(error) || "MCP shutdown failed"), { cause: error });
      if (failure)
        throw new AggregateError([failure, cleanup], failure.message + "\n" + cleanup.message, { cause: failure });
      throw cleanup;
    }
  }
}
