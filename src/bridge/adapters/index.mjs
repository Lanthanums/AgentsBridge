import { dataHome } from "../paths.mjs";
import { discover, pinLaunchSpec, unavailableCliError } from "../discover.mjs";
import { verifiedCapabilities } from "../probed.mjs";
import { CodexAdapter } from "./codex.mjs";
import { CursorAdapter } from "./cursor.mjs";
import { AcpAdapter } from "./acp.mjs";
import { isWorkerKind, usesGoogleAcp, workerKinds } from "../agents.mjs";

/**
 * @typedef {import("../agents.mjs").WorkerKind} WorkerKind
 * @typedef {import("../agents.mjs").ParticipantKind} ParticipantKind
 * @typedef {import("./cursor.mjs").CursorOptions & {
 *   cwd?: string, probe?: boolean, specs?: Partial<Record<WorkerKind, import("../discover.mjs").CliSpec>>
 * }} AdapterOptions
 */

/** @param {{cwd?: string}} [options] */
export function availableWorkers({ cwd } = {}) {
  const specs = discover({ cwd });
  return workerKinds.filter((agent) =>
    specs[agent].available && verifiedCapabilities(dataHome, agent, specs[agent])
  );
}

/** @param {ParticipantKind} kind @param {AdapterOptions} [options] */
export function createAdapter(kind, options = {}) {
  // Older participants can be addressable without a corresponding CLI.
  /** @type {Partial<Record<ParticipantKind, import("../discover.mjs").CliSpec>>} */
  const specs = options.specs ?? discover({ cwd: options.cwd });
  const spec = pinLaunchSpec(specs[kind]);
  if (!spec) throw unavailableCliError(kind);
  if (!isWorkerKind(kind)) throw new Error(`CLI_NOT_PROBED: ${kind}`);
  // Google ACP negotiates at startup, including after self-updates.
  if (usesGoogleAcp(kind))
    return new AcpAdapter(kind, spec);
  const probe = Object.hasOwn(options, "probe") && options.probe === true;
  /** @param {import("../discover.mjs").LaunchSpec} candidate */
  const verifyLaunch = (candidate) => {
    if (!verifiedCapabilities(dataHome, kind, candidate))
      throw new Error(
        `CLI_CAPABILITIES_CHANGED: ${kind}; run CLI probes before enabling this version`,
      );
  };
  if (!probe) verifyLaunch(spec);
  const adapter = kind === "codex"
    ? new CodexAdapter(spec)
    : kind === "cursor"
      ? new CursorAdapter(spec, options)
      : new AcpAdapter(kind, spec);
  if (!probe) adapter.verifyLaunch = verifyLaunch;
  adapter.capabilities.probed = true;
  return adapter;
}
