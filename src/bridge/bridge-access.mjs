import { randomBytes, timingSafeEqual } from "node:crypto";
import { isProcessId, processAncestors } from "../../native/process-tree.mjs";
import { processStarted } from "./task-events.mjs";

const newToken = () => randomBytes(32).toString("hex");

/** @typedef {import("./agents.mjs").WorkerScope} WorkerScope */
/** @typedef {{ scope: WorkerScope, signal: AbortSignal }} Grant */
/** @typedef {{ lifetime: AbortController, tokens: Set<string>, hosts: Map<string, AbortSignal> }} GrantGroup */
/** @typedef {import("./event-envelope.mjs").WrittenEvent} WrittenEvent */
/** @typedef {Pick<WrittenEvent, "collab_id" | "epoch" | "agent"> & { revision: number, registered: number, created?: string }} ManagedHost */

/**
 * @template {{ id: string, epoch: number }} Collaboration
 * @param {{
 *   get(id: string): Collaboration,
 *   assertLive(current: Collaboration, epoch: number): void,
 *   workerMcpBinding(current: Collaboration, agent: string):
 *     { pid: number, token?: string, delegate_depth: number } | null
 * }} engine
 * @param {{ snapshot?: typeof import("../../native/process-tree.mjs").windowsProcessSnapshot }} [options]
 */
export function createBridgeAccess(engine, { snapshot } = {}) {
  const token = newToken();
  const ownerBytes = Buffer.from(token);
  /** @type {Map<string, Grant>} */
  const scopes = new Map();
  /** @type {Map<string, GrantGroup>} */
  const scopeGroups = new Map();
  /** @type {Map<number, ManagedHost | null>} */
  const managedHosts = new Map();
  let hostRevision = 0;

  return {
    token,
    /** @param {import("node:http").IncomingHttpHeaders} headers */
    authenticate(headers) {
      if (headers.origin) return null;
      const supplied = headers.authorization?.replace(/^Bearer /, "") || "";
      const bytes = Buffer.from(supplied);
      const owner =
        bytes.length === ownerBytes.length &&
        timingSafeEqual(bytes, ownerBytes);
      if (owner) return /** @type {const} */ ({ owner: true, scope: undefined, scopeSignal: undefined });
      const grant = scopes.get(supplied);
      if (!grant || grant.signal.aborted) return null;
      return /** @type {const} */ ({ owner: false, scope: grant.scope, scopeSignal: grant.signal });
    },
    /**
     * @param {{ id: string }} collaboration
     * @param {{ to: string, epoch: number, hop: number }} task
     * @param {AbortSignal} [host]
     */
    issue(collaboration, task, host) {
      host?.throwIfAborted();
      const current = engine.get(collaboration.id);
      engine.assertLive(current, task.epoch);
      let group = scopeGroups.get(collaboration.id);
      if (!group) {
        group = { lifetime: new AbortController(), tokens: new Set(), hosts: new Map() };
        scopeGroups.set(collaboration.id, group);
      }
      const capability = newToken();
      scopes.set(capability, {
        scope: Object.freeze({
          collab_id: collaboration.id,
          epoch: task.epoch,
          agent: task.to,
          hop: task.hop,
        }),
        signal: host ? AbortSignal.any([group.lifetime.signal, host]) : group.lifetime.signal,
      });
      group.tokens.add(capability);
      if (host) {
        const agent = task.to;
        group.hosts.set(agent, host);
        host.addEventListener("abort", () => {
          scopes.delete(capability);
          group.tokens.delete(capability);
          if (group.hosts.get(agent) === host) group.hosts.delete(agent);
        }, { once: true, signal: group.lifetime.signal });
      }
      return capability;
    },
    /** @param {string} collabId */
    revoke(collabId) {
      const group = scopeGroups.get(collabId);
      if (!group) return;
      scopeGroups.delete(collabId);
      for (const capability of group.tokens) scopes.delete(capability);
      group.lifetime.abort();
    },
    /**
     * @param {{ pid: number, agent: string }} identity
     * @param {string} url
     * @returns {Promise<Required<import("./paths.mjs").ProcessBinding> | null>}
     */
    async bindProcess({ pid, agent }, url) {
      const revisionAtQuery = hostRevision;
      const { chain, unverifiedParent } = await processAncestors(pid, { snapshot });
      for (const { ProcessId: host, Name, CreatedUtc } of chain) {
        const known = managedHosts.get(host);
        if (known === null) throw new Error("MCP_MANAGED_PROCESS_CLOSED");
        if (!known) {
          // A probe can start its own MCP client even when the provider strips
          // our environment. Unknown job hosts never authorize owner fallback.
          if (/^jobhost(?:-[a-f\d]+)?\.exe$/i.test(Name ?? ""))
            throw new Error("MCP_UNREGISTERED_JOB_HOST");
          continue;
        }
        if (known.revision > revisionAtQuery || known.collab_id == null || known.epoch == null || known.agent == null)
          throw new Error("MCP_MANAGED_PROCESS_CLOSED");
        // Capture the full WMI precision. Two launches can share a millisecond.
        if (!CreatedUtc || !Number.isFinite(known.registered) || Date.parse(CreatedUtc) > known.registered ||
            (known.created !== undefined && known.created !== CreatedUtc))
          throw new Error("MCP_MANAGED_PROCESS_CLOSED");
        const collaboration = engine.get(known.collab_id);
        engine.assertLive(collaboration, known.epoch);
        if (agent !== known.agent)
          throw new Error("MCP_PROCESS_AGENT_MISMATCH");

        const binding = engine.workerMcpBinding(collaboration, known.agent);
        if (binding?.pid !== host)
          throw new Error("MCP_MANAGED_PROCESS_CLOSED");
        if (!binding.token) throw new Error("MCP_SCOPE_REVOKED");
        const scope = scopes.get(binding.token)?.scope;
        if (
          !scope ||
          scope.collab_id !== collaboration.id ||
          scope.epoch !== collaboration.epoch ||
          scope.agent !== known.agent
        )
          throw new Error("MCP_SCOPE_REVOKED");
        known.created = CreatedUtc;
        return {
          url,
          token: binding.token,
          collab_id: collaboration.id,
          epoch: collaboration.epoch,
          agent: known.agent,
          delegate_depth: binding.delegate_depth,
        };
      }
      if (unverifiedParent !== null && managedHosts.has(unverifiedParent))
        throw new Error("MCP_MANAGED_PROCESS_CLOSED");
      return null;
    },
    /** @param {WrittenEvent} event */
    observe(event) {
      if (event.type === processStarted) {
        // A known PID blocks fallback even if its collaboration is missing.
        // An absent PID must never collide with the ancestry root marker.
        const pid = event.data.host_pid;
        if (!isProcessId(pid)) return;
        const known = {
          registered: Date.parse(event.time),
          collab_id: event.collab_id,
          epoch: event.epoch,
          agent: event.agent,
          revision: ++hostRevision,
        };
        managedHosts.set(pid, known);
        if (event.collab_id && event.agent) {
          const group = scopeGroups.get(event.collab_id);
          const launch = group?.hosts.get(event.agent);
          const signal = group && launch ? AbortSignal.any([group.lifetime.signal, launch]) : group?.lifetime.signal;
          // Retain only the retired PID, never the grant. A delayed close cannot
          // revoke a later launch that already reused the same number.
          const retire = () => {
            if (managedHosts.get(pid) === known) managedHosts.set(pid, null);
          };
          if (signal?.aborted) retire();
          else signal?.addEventListener("abort", retire, { once: true });
        }
      }
    },
  };
}
