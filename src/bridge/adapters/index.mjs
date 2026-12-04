import { dataHome } from "../paths.mjs";
import { discover } from "../discover.mjs";
import { verifiedCapabilities } from "../probed.mjs";
import { CodexAdapter } from "./codex.mjs";
import { DshAdapter } from "./dsh.mjs";
import { KimiAdapter } from "./kimi.mjs";
import { CursorAdapter } from "./cursor.mjs";
import { AcpAdapter } from "./acp.mjs";
import { usesGoogleAcp } from "../agents.mjs";

export function availableWorkers({ cwd } = {}) {
  return Object.entries(discover({ cwd }))
    .filter(
      ([agent, spec]) =>
        spec.available && verifiedCapabilities(dataHome, agent, spec),
    )
    .map(([agent]) => agent);
}

export function createAdapter(kind, options = {}) {
  const spec = (options.specs || discover({ cwd: options.cwd }))[kind];
  if (!spec?.available) throw new Error(`CLI_NOT_INSTALLED: ${kind}`);
  // These CLIs negotiate ACP capabilities at startup, including after self-updates.
  if (usesGoogleAcp(kind))
    return new AcpAdapter(kind, spec, {
      persistent: true,
      interrupt: "protocol_and_tree",
      token_delta: true,
    });
  const Cls = {
    codex: CodexAdapter,
    dsh: DshAdapter,
    kimi: KimiAdapter,
    cursor: CursorAdapter,
  }[kind];
  if (!Cls) throw new Error(`CLI_NOT_PROBED: ${kind}`);
  const probe = options.probe;
  const verifyLaunch = (candidate) => {
    if (!verifiedCapabilities(dataHome, kind, candidate) && !probe)
      throw new Error(
        `CLI_CAPABILITIES_CHANGED: ${kind}; run CLI probes before enabling this version`,
      );
  };
  verifyLaunch(spec);
  const adapter = new Cls(spec, options);
  if (!probe) adapter.verifyLaunch = verifyLaunch;
  adapter.capabilities.probed = true;
  return adapter;
}
