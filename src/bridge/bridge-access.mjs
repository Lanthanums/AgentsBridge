import { randomBytes, timingSafeEqual } from "node:crypto";
import { processAncestors } from "../../native/process-tree.mjs";

const newToken = () => randomBytes(32).toString("hex");

export function createBridgeAccess(engine, { snapshot } = {}) {
  const token = newToken();
  const ownerBytes = Buffer.from(token);
  const scopes = new Map();
  const scopeGroups = new Map();
  const managedHosts = new Map();
  let hostRevision = 0;

  return {
    token,
    authenticate(headers) {
      if (headers.origin) return null;
      const supplied = headers.authorization?.replace(/^Bearer /, "") || "";
      const bytes = Buffer.from(supplied);
      const owner =
        bytes.length === ownerBytes.length &&
        timingSafeEqual(bytes, ownerBytes);
      const grant = scopes.get(supplied);
      return owner || grant ? { owner, scope: grant?.scope, scopeSignal: grant?.signal } : null;
    },
    issue(collaboration, task) {
      const current = engine.get(collaboration.id);
      engine.assertLive(current, task.epoch);
      let group = scopeGroups.get(collaboration.id);
      if (!group) {
        group = { lifetime: new AbortController(), tokens: new Set() };
        scopeGroups.set(collaboration.id, group);
      }
      const capability = newToken();
      scopes.set(capability, {
        scope: {
          collab_id: collaboration.id,
          epoch: task.epoch,
          agent: task.to,
          hop: task.hop,
        },
        signal: group.lifetime.signal,
      });
      group.tokens.add(capability);
      return capability;
    },
    revoke(collabId) {
      const group = scopeGroups.get(collabId);
      if (!group) return;
      scopeGroups.delete(collabId);
      for (const capability of group.tokens) scopes.delete(capability);
      group.lifetime.abort();
    },
    async bindProcess({ pid, agent }, url) {
      const revisionAtQuery = hostRevision;
      const { chain, unverifiedParent } = await processAncestors(pid, { snapshot });
      for (const host of chain) {
        const known = managedHosts.get(host);
        if (!known) continue;
        if (known.revision > revisionAtQuery)
          throw new Error("MCP_MANAGED_PROCESS_CLOSED");
        const collaboration = engine.get(known.collab_id);
        engine.assertLive(collaboration, known.epoch);
        if (agent !== known.agent)
          throw new Error("MCP_PROCESS_AGENT_MISMATCH");

        const binding = engine.workerMcpBinding(collaboration, known.agent);
        if (binding?.pid !== host)
          throw new Error("MCP_MANAGED_PROCESS_CLOSED");
        const scope = scopes.get(binding.token)?.scope;
        if (
          !scope ||
          scope.collab_id !== collaboration.id ||
          scope.epoch !== collaboration.epoch ||
          scope.agent !== known.agent
        )
          throw new Error("MCP_SCOPE_REVOKED");
        return {
          url,
          token: binding.token,
          collab_id: collaboration.id,
          epoch: collaboration.epoch,
          agent: known.agent,
          delegate_depth: binding.delegate_depth,
        };
      }
      if (managedHosts.has(unverifiedParent))
        throw new Error("MCP_MANAGED_PROCESS_CLOSED");
      return null;
    },
    observe(event) {
      if (event.type === "process.started") {
        managedHosts.set(event.data.host_pid, {
          collab_id: event.collab_id,
          epoch: event.epoch,
          agent: event.agent,
          revision: ++hostRevision,
        });
      }
    },
  };
}
