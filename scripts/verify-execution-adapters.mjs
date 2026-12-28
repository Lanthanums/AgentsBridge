import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { join } from "node:path";
import { saveProbeEvidence, withProbeOutput } from "./verification-run.mjs";
import { dataHome } from "../src/bridge/paths.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";
import { executionProbeAgents, probeAdapterPair } from "./adapter-probe.mjs";
import { createModelCatalog } from "../src/bridge/execution-options.mjs";
import { publishCliCapabilities } from "./publish-cli-capabilities.mjs";
import { createProbeDiscovery } from "./cli-probe-run.mjs";
import { verificationOptions } from "./verification-options.mjs";

if (isDirectRun(import.meta)) {
  const { selected } = verificationOptions({ allowed: executionProbeAgents });
  const reportPath = join(projectRoot, "outputs/model-options/execution-live.json");
  await withProbeOutput(projectRoot, reportPath, async (writer) => {
    /** @type {import("./adapter-probe.mjs").ProbeResult[]} */
    const results = [];
    let checkReport = writer.publish(results);
    const discover = createProbeDiscovery();
    const probe = discover(() => checkReport());
    for (const kind of selected) {
      probe.assertCurrent();
      const modelCatalog = createModelCatalog();
      const result = await probeAdapterPair(kind, { ...probe, modelCatalog });
      if (!result.verified) process.exitCode = 1;
      results.push(result);
      saveProbeEvidence(() => {
        checkReport = writer.publish(results);
        console.log(JSON.stringify(result));
      }, result.error, result.cleanup_error);
      if (result.verified) {
        publishCliCapabilities(dataHome, {
          [kind]: {
            verified: true,
            fingerprint: result.fingerprint,
            probed_at: result.probed_at,
            execution_probe: "outputs/model-options/execution-live.json",
          },
        }, { checkEvidence: probe.assertCurrent });
      }
      if (result.cleanup_error != null) break;
    }
  });
}
