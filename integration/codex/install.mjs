import { join } from "node:path";
import { home, node, bridgeScript, configSnapshot, isDirectRun } from "../shared.mjs";
import { sourceVersion } from "../../src/bridge/version.mjs";
export function plan(file = join(home, ".codex/config.toml")) {
  const source = configSnapshot(file, { allowMissing: true });
  const old = source.text;
  const removed = new Set();
  let skip = false;
  const kept = [];
  for (const line of old.split(/\r?\n/)) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (header) {
      const m = header[1].match(
        /^mcp_servers\.((?:"[^"]+")|(?:'[^']+')|(?:[^.]+))(?:\.|$)/,
      );
      const name = m?.[1].replace(/^['"]|['"]$/g, "");
      skip = Boolean(name && (name === "mesh" || /grix/i.test(name)));
      if (skip) removed.add(name);
    }
    if (!skip) kept.push(line);
  }
  const block = `[mcp_servers.mesh]\ncommand = ${JSON.stringify(node)}\nargs = [${JSON.stringify(bridgeScript)}]\nstartup_timeout_sec = 20\ntool_timeout_sec = 30\n\n[mcp_servers.mesh.env]\nAGENTSBRIDGE_AGENT = "codex"\nAGENTSBRIDGE_PROTOCOL_VERSION = "2"\nAGENTSBRIDGE_RUNTIME_BUILD = "${sourceVersion()}"\n`;
  const value = kept.join("\n").trimEnd() + "\n\n" + block;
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
      removed_sections: [...removed],
      command: node,
      args: [bridgeScript],
      changed: old !== value,
    },
  };
}
async function main() {
  const p = plan();
  const install = process.argv.includes("--install");
  if (install && p.old !== p.value)
    p.summary.write = await p.publish();
  console.log(JSON.stringify({
    mode: install ? "install" : "dry-run",
    ...p.summary,
  }, null, 2));
}

if (isDirectRun(import.meta)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
