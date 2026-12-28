import { join } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";

/** @typedef {{ url: string, token: string }} BridgeEndpoint */
/** @typedef {BridgeEndpoint & {
 *   collab_id: string, epoch: number, agent?: string, delegate_depth?: number
 * }} ProcessBinding */
/** @typedef {BridgeEndpoint & { pid?: number, home?: string, started_at?: string }} BridgeDescriptor */

export const dataHome =
  process.env.AGENTSBRIDGE_HOME ||
  join(process.env.LOCALAPPDATA || homedir(), "AgentsBridge/mesh-v2");

/** @param {string} home */
export function endpointFileFor(home) {
  return join(home, "endpoint.json");
}

/**
 * @param {string} home
 * @param {"ui" | "service"} channel
 */
function pipeFor(home, channel) {
  if (process.platform !== "win32") return join(home, `${channel}.sock`);
  // The original spelling of home is part of the address used by existing clients.
  const suffix = createHash("sha256").update(home).digest("hex").slice(0, 16);
  return `\\\\.\\pipe\\agentsbridge-${channel}-${suffix}`;
}

/** @param {string} home */
export const uiPipeFor = (home) => pipeFor(home, "ui");

export const endpointFile = endpointFileFor(dataHome);
export const uiPipe = uiPipeFor(dataHome);
export const bridgePipe = pipeFor(dataHome, "service");

// Keep the old cache completely independent for rollback. Both derive from
// the same append-only log. Only a reconciled index is returned to readers.
/** @param {string} home */
export function journalIndexPath(home) {
  return join(home, "events-index-v5.sqlite");
}
