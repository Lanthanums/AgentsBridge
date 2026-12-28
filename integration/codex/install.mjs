import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "@decimalturn/toml-patch";
import { isDirectRun } from "../../src/bridge/entrypoint.mjs";
import { isJsonObject } from "../../src/bridge/json-object.mjs";
import { sourceVersion } from "../../src/bridge/version.mjs";
import { home, meshConfig, configSnapshot, installationRequested } from "../shared.mjs";

function codexServer() {
  const mesh = meshConfig("codex");
  return {
    ...mesh,
    startup_timeout_sec: 20n,
    tool_timeout_sec: 30n,
    env: {
      ...mesh.env,
      AGENTSBRIDGE_PROTOCOL_VERSION: "2",
      AGENTSBRIDGE_RUNTIME_BUILD: sourceVersion(),
    },
  };
}

// Parser errors may contain source lines and credentials. Keep them out of
// the CLI report, and refuse to publish if the rewritten data differs.
/** @param {string} old */
function migrate(old) {
  const mesh = codexServer();
  const options = { integersAsBigInt: true };
  try {
    const doc = parseDocument(old, options);
    /** @type {unknown} */
    const original = doc.toJsObject;
    if (!isJsonObject(original)) throw new Error();
    const servers = original.mcp_servers;
    if (servers !== undefined && (!isJsonObject(servers) || servers instanceof Date)) throw new Error();
    const kept = { ...servers };
    const removed = Object.keys(kept).filter((name) => name === "mesh" || /grix/i.test(name));
    for (const name of removed) delete kept[name];
    const next = { ...original, mcp_servers: { ...kept, mesh } };
    if (isDeepStrictEqual(original, next)) return { value: old, removed, mesh };
    // TOML 1.0 accepts trailing commas in arrays but not in inline tables.
    doc.patch(next, { inlineTableStart: 3, multilineTable: false, trailingComma: false });
    const value = doc.toTomlString;
    if (!isDeepStrictEqual(parseDocument(value, options).toJsObject, next)) throw new Error();
    return { value, removed, mesh };
  } catch {
    throw new Error("Cannot safely update Codex TOML. Check the configuration. No changes made.");
  }
}

export function plan(file = join(home, ".codex/config.toml")) {
  const source = configSnapshot(file, { allowMissing: true });
  const old = source.text;
  const { value, removed, mesh } = migrate(old);
  return {
    file,
    old,
    value,
    publish() {
      return source.publish(value, "codex");
    },
    summary: {
      path: file,
      actor: "codex",
      removed_sections: removed,
      command: mesh.command,
      args: mesh.args,
      changed: old !== value,
    },
  };
}

async function main() {
  const install = installationRequested(process.argv.slice(2));
  const p = plan();
  const write = install && p.summary.changed ? await p.publish() : undefined;
  console.log(JSON.stringify({
    mode: install ? "install" : "dry-run",
    ...p.summary,
    write,
  }, null, 2));
}

if (isDirectRun(import.meta)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
