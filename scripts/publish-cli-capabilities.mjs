import { mkdirSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { cliProbeWorkspace as cwd } from "./cli-probe-run.mjs";
import { discover } from "../src/bridge/discover.mjs";
import { cliCapabilitiesPendingName, withAssetLock } from "./asset-publication.mjs";
import {
  changedCliError,
  cliCapabilitiesPath,
  cliFingerprint,
  hasVerificationClaim,
  readCliCapabilities,
} from "../src/bridge/probed.mjs";
import { publishFile } from "../src/bridge/file-publication.mjs";
import { isWorkerKind } from "../src/bridge/agents.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";

/**
 * @typedef {import("../src/bridge/agents.mjs").WorkerKind} WorkerKind
 * @typedef {{verified: true, fingerprint: string, probed_at: string}} VerifiedProbe
 * @typedef {({verified: false, fingerprint?: string | null, probed_at?: null} | VerifiedProbe)
 *   & Record<string, unknown>} Proposal
 * @typedef {Partial<Record<WorkerKind, Proposal>>} Proposals
 */

// Discovery is repeated at publication because an automatic update may
// switch to a new directory without changing the old executable.
/** @param {WorkerKind} kind */
function installedFingerprint(kind) {
  const spec = discover({ cwd })[kind];
  return spec.available ? cliFingerprint(spec) : null;
}

/**
 * @param {string} project @param {Proposals} proposals
 * @param {{checkEvidence: import("../src/bridge/file-publication.mjs").PublicationCheck,
 *   currentFingerprint?: (kind: WorkerKind) => string | null}} options
 */
export function publishCliCapabilities(project, proposals, { checkEvidence, currentFingerprint = installedFingerprint }) {
  mkdirSync(project, { recursive: true });
  withAssetLock(project, ({ root, assets, missing, checkOutput }) => {
    // A different probe may have taken over while the asset writer waited.
    checkEvidence();
    const file = cliCapabilitiesPath(root);
    const original = readCliCapabilities(root, { forUpdate: true });
    const previous = original ?? {
      schema_version: 1,
      agents: {},
    };
    const agents = { ...previous.agents };
    /** @type {Map<WorkerKind, string>} */
    const claims = new Map();
    let changed = false;
    for (const [kind, input] of Object.entries(proposals)) {
      const proposal = { ...input };
      const valid = proposal.verified === false || (hasVerificationClaim(proposal) &&
        typeof proposal.probed_at === "string" && Number.isFinite(Date.parse(proposal.probed_at)));
      if (!isWorkerKind(kind) || typeof proposal.toJSON === "function" || !valid)
        throw new Error("INVALID_CLI_CAPABILITY_PROPOSAL: " + kind);
      if (Object.hasOwn(agents, kind) && !proposal.verified) continue;
      const current = agents[kind];
      if (current !== undefined && !isJsonObject(current))
        throw new Error("INVALID_CLI_CAPABILITY_MANIFEST: " + kind);
      if (
        proposal.verified && hasVerificationClaim(current) &&
        typeof current.probed_at === "string" &&
        Date.parse(current.probed_at) > Date.parse(proposal.probed_at)
      )
        continue;
      const retained = { ...current };
      // Diagnostic paths only vouch for the installation that produced them.
      if (retained.fingerprint !== proposal.fingerprint) {
        delete retained.adapter_probe;
        delete retained.execution_probe;
      }
      if (proposal.verified) claims.set(kind, proposal.fingerprint);
      agents[kind] = { ...retained, ...proposal };
      changed = true;
    }
    if (!changed) return;
    const data = JSON.stringify({ ...previous, agents }, null, 2) + "\n";
    if (missing) mkdirSync(assets);
    publishFile(
      file,
      data,
      cliCapabilitiesPendingName,
      {
        checkOutput,
        beforeReplace() {
          for (const [kind, fingerprint] of claims)
            if (currentFingerprint(kind) !== fingerprint) throw changedCliError(kind);
          checkEvidence();
          checkOutput();
          // An editor outside our SQLite writer lock can change the manifest.
          if (!isDeepStrictEqual(original, readCliCapabilities(root, { forUpdate: true })))
            throw new Error("CLI_CAPABILITY_MANIFEST_CHANGED");
        },
      },
    );
  });
}
