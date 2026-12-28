import { dataHome } from "../src/bridge/paths.mjs";
import { isWorkerKind } from "../src/bridge/agents.mjs";
import { publishCliCapabilities } from "./publish-cli-capabilities.mjs";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { probeAdapterPair } from "./adapter-probe.mjs";
import { withProbeRecord, createProbeDiscovery } from "./cli-probe-run.mjs";
import { verificationOptions } from "./verification-options.mjs";

if (isDirectRun(import.meta)) {
  // Preserve positional selections from the public CLI. Never start a
  // billable probe on an empty command line.
  const args = process.argv.slice(2);
  if (!args.length) throw new Error("Select one or more agents, e.g. npm run verify:adapters -- codex");
  const { selected } = verificationOptions({}, args.every(isWorkerKind)
    ? ["--agents=" + args.join(",")] : args);
  const discover = createProbeDiscovery();
  for (const kind of selected) {
    const result = await withProbeRecord(kind, "adapter", async (record) => {
      /** @type {import("../src/bridge/agents.mjs").WorkerEvent[]} */
      const raw = [];
      const probe = discover(record.assertCurrent);
      const result = await probeAdapterPair(kind, { ...probe, onEvent: (event) => raw.push(event) });
      const checkEvidence = record.finish(result, raw);
      if (result.verified) {
        const { verified, fingerprint, probed_at } = result;
        publishCliCapabilities(dataHome, { [kind]: { verified, fingerprint, probed_at } }, { checkEvidence });
      }
      return result;
    }, { verified: false });
    console.log(JSON.stringify(result));
    if (!result.verified) process.exitCode = 1;
    if (result.cleanup_error != null) break;
  }
}
