import { isJsonObject } from "../json-object.mjs";
import { usesGoogleAcp } from "../agents.mjs";
import { applicationVersion } from "../version.mjs";

/** @param {import("../agents.mjs").WorkerKind} [kind] */
export function acpArgs(kind) {
  if (kind && usesGoogleAcp(kind)) return ["acp"];
  if (kind === "dsh") return ["--profile", "acp"];
  return ["--auto", "acp"];
}

/**
 * @param {unknown} options
 * @param {{allowAlways?: boolean}} [policy]
 * @returns {{policy: "allow_once" | "allow_always",
 *   outcome: {outcome: "selected", optionId: string} | {outcome: "cancelled"}}}
 */
export function acpPermissionDecision(options, { allowAlways = false } = {}) {
  /** @type {Array<{kind?: unknown, optionId?: unknown} | null>} */
  const choices = Array.isArray(options) ? options : [];
  const once = choices.find((option) => option?.kind === "allow_once");
  // A malformed one-time offer cannot be escalated to a persistent grant.
  const selected = once ?? (allowAlways === true
    ? choices.find((option) => option?.kind === "allow_always")
    : undefined);
  const id = selected?.optionId;
  if (typeof id !== "string" || !id.trim() || choices.filter((option) => option?.optionId === id).length !== 1)
    return { policy: "allow_once", outcome: { outcome: "cancelled" } };
  return {
    policy: once ? "allow_once" : "allow_always",
    outcome: { outcome: "selected", optionId: id },
  };
}

/** @param {unknown} value */
function advertised(value) {
  // A capability object (even {}) enables the method. Keep explicit legacy true.
  return value === true || isJsonObject(value);
}

/**
 * @typedef {{loadSession: boolean, resume: boolean, list: boolean}} AcpCapabilities
 * @param {Pick<import("../process.mjs").Rpc, "request">} rpc
 * @param {{kind?: import("../agents.mjs").WorkerKind, name: string, version?: string, timeout: number}} options
 */
export async function initializeAcp(rpc, {
  kind, name, version = applicationVersion(), timeout,
}) {
  const response = await rpc.request(
    "initialize",
    { protocolVersion: 1, clientInfo: { name, version }, clientCapabilities: {} },
    timeout,
  );
  if (!isJsonObject(response))
    throw new Error("ACP_INITIALIZATION_INVALID");
  /** @type {{protocolVersion?: unknown, agentCapabilities?: {
   *   loadSession?: unknown, sessionCapabilities?: {resume?: unknown, list?: unknown}
   * }}} */
  const initialization = response;
  const native = initialization.agentCapabilities;
  const capabilities = {
    loadSession: native?.loadSession === true,
    resume: advertised(native?.sessionCapabilities?.resume),
    list: advertised(native?.sessionCapabilities?.list),
  };
  if (kind && usesGoogleAcp(kind) && (initialization.protocolVersion !== 1 ||
      !(capabilities.loadSession || capabilities.resume)))
    throw new Error(`CLI_ACP_RESUME_UNSUPPORTED: ${kind}`);
  return { initialization, capabilities };
}
