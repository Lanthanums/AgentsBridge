import { workerKinds } from "../../src/bridge/agents.mjs";
import { createAdapter, availableWorkers } from "../../src/bridge/adapters/index.mjs";
import { discover } from "../../src/bridge/discover.mjs";
import { beginCliProbe, cliFingerprint, cliInstallationRevision, readCliCapabilities, verifiedCapabilities } from "../../src/bridge/probed.mjs";

const installed = discover({ cwd: "project" });
for (const worker of workerKinds) {
  const spec = installed[worker];
  cliInstallationRevision(spec, "project")?.trim();
  cliFingerprint(spec)?.trim();
  if (spec.available) {
    spec.command.trim();
    beginCliProbe(worker, spec)().trim();
  }
}
const evidence = verifiedCapabilities("project", "codex", installed.codex);
if (evidence) evidence.fingerprint.trim();
// @ts-expect-error An uninstalled CLI can lack an executable.
installed.cursor.command.trim();
// @ts-expect-error A retired CLI is not discoverable at launch.
installed.gemini;
// @ts-expect-error A file can change between discovery and hashing.
cliFingerprint(installed.codex).trim();
// @ts-expect-error Command arguments must be strings.
cliFingerprint({ command: "node", args: [12] });
// @ts-expect-error A raw record does not authorize a launch.
readCliCapabilities("project")?.agents?.codex?.fingerprint.trim();

for (const kind of availableWorkers({ cwd: "." })) {
  const adapter = createAdapter(kind, { specs: installed });
  adapter.launchSpec.command.trim();
  // @ts-expect-error The executable is bound before the first native process.
  adapter.launchSpec.command = "next";
  // @ts-expect-error The entire specification is private to its adapter.
  adapter.spec = installed[kind];
}
// @ts-expect-error Probe bypass requires a literal boolean at the call boundary.
createAdapter("cursor", { probe: "false" });
// @ts-expect-error A discovery-only CLI cannot become a worker.
createAdapter("claude");
// @ts-expect-error An adapter factory expects a full CLI entry.
createAdapter("cursor", { specs: { cursor: { available: true } } });
