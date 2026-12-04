import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  cliCapabilitiesPath,
  readCliCapabilities,
} from "../src/bridge/probed.mjs";
import { publishFile } from "../src/bridge/file-publication.mjs";

export const cliCapabilitiesPendingName = ".cli-capabilities.pending";

export function publishCliCapabilities(root, proposals) {
  const file = cliCapabilitiesPath(root);
  const pending = join(dirname(file), cliCapabilitiesPendingName);
  const outputs = join(root, "outputs");
  mkdirSync(outputs, { recursive: true });
  const lock = new DatabaseSync(
    join(outputs, "cli-capabilities-writer.sqlite"),
  );
  try {
    // The database holds only the writer lock. The local JSON owns the evidence.
    lock.exec("PRAGMA busy_timeout = 10000; BEGIN IMMEDIATE;");
    rmSync(pending, { force: true });
    const previous = readCliCapabilities(root) ?? {
      schema_version: 1,
      agents: {},
    };
    const agents = { ...previous.agents };
    let changed = false;
    for (const [kind, proposal] of Object.entries(proposals)) {
      const current = agents[kind];
      if (
        current?.verified &&
        Date.parse(current.probed_at) > Date.parse(proposal.probed_at)
      )
        continue;
      if (Object.hasOwn(agents, kind) && !proposal.verified) continue;
      agents[kind] = { ...current, ...proposal };
      changed = true;
    }
    if (!changed) return;
    mkdirSync(dirname(file), { recursive: true });
    publishFile(
      file,
      JSON.stringify({ ...previous, agents }, null, 2) + "\n",
      cliCapabilitiesPendingName,
    );
  } finally {
    lock.close();
  }
}
