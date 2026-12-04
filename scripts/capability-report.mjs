import {
  readFileSync,
  writeFileSync,
  readdirSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { dataHome } from "../src/bridge/paths.mjs";
import { discover, projectRoot } from "../src/bridge/discover.mjs";
import { cliFingerprint } from "../src/bridge/probed.mjs";
import { publishCliCapabilities } from "./publish-cli-capabilities.mjs";
import { cliProbeOutput as dir, cliProbeWorkspace as cwd } from "./cli-probe-paths.mjs";
const catalog = {
  generated_at: new Date().toISOString(),
  observed: {},
  declared: {},
  examples: {},
};
for (const kind of ["codex", "dsh", "kimi", "cursor"]) {
  const set = new Set();
  let example;
  for (const file of readdirSync(dir).filter(
    (f) => f.startsWith(kind + "-") && f.endsWith(".jsonl"),
  )) {
    for (const line of readFileSync(join(dir, file), "utf8")
      .split("\n")
      .filter(Boolean)) {
      try {
        let e = JSON.parse(line);
        if (file.endsWith("-adapter.jsonl") && e.type !== "native") continue;
        if (e.type === "native") e = e.data;
        const key =
          e.method === "session/update"
            ? `session/update:${e.params.update.sessionUpdate}`
            : e.type || e.method || e.role;
        if (key) set.add(key);
        if (
          !example &&
          (e.type === "result" ||
            e.method === "session/update" ||
            e.type === "turn.completed")
        )
          example = e;
      } catch {}
    }
  }
  catalog.observed[kind] = [...set].sort();
  catalog.examples[kind] = example;
}
const schema = join(
  projectRoot,
  "private/codex-schema/ServerNotification.json",
);
if (existsSync(schema)) {
  const all = new Set();
  function walk(v) {
    if (!v || typeof v !== "object") return;
    const method = v.properties?.method;
    if (method?.const) all.add(method.const);
    for (const s of method?.enum || []) all.add(s);
    Object.values(v).forEach(walk);
  }
  walk(JSON.parse(readFileSync(schema, "utf8")));
  catalog.declared.codex_app_server = {
    source:
      "local codex app-server generate-json-schema, ServerNotification.json",
    methods: [...all].sort(),
  };
}
catalog.declared.dsh_headless = {
  source: "installed dsh-headless/lib/json-stream-*.js",
  types: [
    "session",
    "status",
    "thinking",
    "text",
    "tool_start",
    "tool_end",
    "usage",
    "error",
    "final",
  ],
};
catalog.declared.kimi_print = {
  source: "installed PromptJsonWriter and CLI metadata writer",
  types: [
    "system.version",
    "session.resume_hint",
    "assistant (role)",
    "tool (role)",
    "hook/goal metadata when requested",
  ],
};
catalog.declared.cursor_headless = {
  source:
    "installed CLI help, actual JSONL samples; newer event types remain native references",
  types: ["system", "user", "thinking", "assistant", "tool_call", "result"],
};
for (const [kind, source] of [
  [
    "dsh",
    join(
      process.env.APPDATA,
      "npm/node_modules/@deepseek-ai/dsh/node_modules/@agentclientprotocol/sdk/dist/schema/types.gen.d.ts",
    ),
  ],
  [
    "kimi",
    join(
      process.env.APPDATA,
      "npm/node_modules/@moonshot-ai/kimi-code/dist/main.mjs",
    ),
  ],
]) {
  if (!existsSync(source)) continue;
  const types = [
    ...new Set(
      [
        ...readFileSync(source, "utf8").matchAll(
          /sessionUpdate:\s*"([a-z_]+)"/g,
        ),
      ].map((m) => m[1]),
    ),
  ].sort();
  catalog.declared[`${kind}_acp`] = {
    source,
    types,
    note: "Installed protocol union; observed is separate. An unknown variant remains a raw native reference, not a claimed adapter feature.",
  };
}
writeFileSync(
  join(dir, "event-catalog.json"),
  JSON.stringify(catalog, null, 2),
);
const specs = discover({ cwd });
const proposals = {};
for (const kind of ["codex", "dsh", "kimi", "cursor"]) {
  const path = join(dir, `${kind}-adapter.json`);
  const r = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const fingerprint = cliFingerprint(specs[kind]);
  const probeTime =
    typeof r.probed_at === "string" ? Date.parse(r.probed_at) : NaN;
  const verified = Boolean(
    fingerprint &&
    r.fingerprint === fingerprint &&
    Number.isFinite(probeTime) &&
    r.session_id &&
    r.resume_match &&
    r.context_preserved &&
    !r.error,
  );
  proposals[kind] = {
    verified,
    fingerprint,
    persistent: kind !== "cursor",
    token_delta: kind !== "dsh",
    interrupt: kind === "cursor" ? "tree" : "protocol_and_tree",
    usage: kind === "dsh" || kind === "kimi" ? "context_only" : "native_tokens",
    probed_at: verified ? r.probed_at : null,
  };
}
publishCliCapabilities(dataHome, proposals);
console.log(
  JSON.stringify({
    observed: catalog.observed,
    codex_declared_count: catalog.declared.codex_app_server?.methods.length,
  }),
);
