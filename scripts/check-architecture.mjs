import { readdirSync } from "node:fs";
import { build } from "esbuild";
import { isBuildSourcePath } from "./build-stamp.mjs";
import { stagedRuntimeImportProblem } from "./staged-runtime-imports.mjs";

const entryPoints = ["src", "native", "scripts", "integration", "tests"].flatMap((directory) =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name))
    .map((entry) => `${entry.parentPath}/${entry.name}`),
);

const { metafile } = await build({
  entryPoints,
  bundle: true,
  write: false,
  metafile: true,
  outdir: "dist",
  platform: "node",
  format: "esm",
  jsx: "automatic",
  tsconfigRaw: {},
  packages: "external",
  loader: { ".woff2": "file" },
});

const browserDomain = new Set([
  "src/bridge/agents.mjs",
  "src/bridge/artifact-events.mjs",
  "src/bridge/budget.mjs",
  "src/bridge/collaboration-events.mjs",
  "src/bridge/command-events.mjs",
  "src/bridge/completion.mjs",
  "src/bridge/cursor-models.mjs",
  "src/bridge/history-paging.mjs",
  "src/bridge/message-events.mjs",
  "src/bridge/participant-events.mjs",
  "src/bridge/task-events.mjs",
  "src/bridge/usage-events.mjs",
]);
const browserPackages = new Set(["react", "react-dom/client", "react/jsx-runtime", "reicon-react", "@fontsource-variable/geist"]);
const desktopContracts = new Set([
  "src/desktop/request-contract.mjs",
  "src/desktop/event-updates.mjs",
]);
const desktopQaSuites = new Set([
  "scripts/verify-ui.mjs",
  "scripts/verify-ui-live.mjs",
  "scripts/verify-paging-ui.mjs",
  "scripts/verify-resilience-ui.mjs",
]);
const desktopQaHarnessImports = new Set(["src/bridge/client.mjs", "src/bridge/discover.mjs"]);
const privateProductionModules = [
  {
    label: "Private daemon service",
    modules: [
      "src/bridge/bridge-access.mjs",
      "src/bridge/bridge-rpc.mjs",
      "src/bridge/event-subscriptions.mjs",
      "src/bridge/rpc-http.mjs",
    ],
    consumers: ["src/bridge/daemon.mjs"],
  },
  {
    label: "Private engine runtime",
    modules: [
      "src/bridge/artifact-operations.mjs",
      "src/bridge/budget-runtime.mjs",
      "src/bridge/deliverables.mjs",
      "src/bridge/task-activity.mjs",
      "src/bridge/task-admission.mjs",
      "src/bridge/task-commands.mjs",
      "src/bridge/task-outcomes.mjs",
      "src/bridge/task-output.mjs",
      "src/bridge/task-scheduler.mjs",
      "src/bridge/worker-runtime.mjs",
    ],
    consumers: ["src/bridge/engine.mjs"],
  },
  {
    label: "Private worker transport",
    modules: ["src/bridge/process-transport.mjs"],
    consumers: ["src/bridge/process.mjs"],
  },
  {
    label: "Private bridge event client",
    modules: ["src/bridge/event-stream-client.mjs"],
    consumers: ["src/bridge/client.mjs"],
  },
  {
    label: "Private desktop service",
    modules: [
      "src/desktop/collaboration-session.mjs",
      "src/desktop/native-drag-monitor.mjs",
      "src/desktop/window-geometry.mjs",
      "src/desktop/window-presentation.mjs",
      "src/desktop/window-profile.mjs",
    ],
    consumers: ["src/desktop/main.mjs"],
  },
  {
    label: "Model catalog boundary",
    modules: ["src/bridge/execution-options.mjs"],
    consumers: ["src/bridge/daemon.mjs", "src/bridge/adapters/cursor.mjs"],
  },
  {
    label: "ACP adapter boundary",
    modules: ["src/bridge/adapters/acp-profile.mjs"],
    consumers: ["src/bridge/adapters/acp.mjs", "src/bridge/execution-options.mjs"],
  },
  {
    label: "Codex model list boundary",
    modules: ["src/bridge/adapters/codex-models.mjs"],
    consumers: ["src/bridge/adapters/codex.mjs", "src/bridge/execution-options.mjs"],
  },
  {
    label: "Codex turn boundary",
    modules: ["src/bridge/adapters/codex-turn.mjs"],
    consumers: ["src/bridge/adapters/codex.mjs"],
  },
  {
    label: "Cursor turn boundary",
    modules: ["src/bridge/adapters/cursor-turn.mjs"],
    consumers: ["src/bridge/adapters/cursor.mjs"],
  },
  {
    label: "Native RPC paging boundary",
    modules: ["src/bridge/adapters/rpc-pages.mjs"],
    consumers: ["src/bridge/adapters/acp-profile.mjs", "src/bridge/adapters/codex-models.mjs"],
  },
  {
    label: "NDJSON line framing boundary",
    modules: ["src/bridge/line-framing.mjs"],
    consumers: ["src/bridge/event-stream-client.mjs", "src/bridge/process-transport.mjs"],
  },
];
const showGraph = process.argv.includes("--graph");
const problems = new Set();
const active = new Set();
const visited = new Set();
const inputs = Object.entries(metafile.inputs).sort(([a], [b]) =>
  a.localeCompare(b, "en"),
);

function visit(file) {
  if (active.has(file)) {
    const stack = [...active];
    const cycle = [...stack.slice(stack.indexOf(file)), file];
    problems.add(`Dependency cycle: ${cycle.join(" -> ")}`);
    return;
  }
  if (visited.has(file)) return;
  active.add(file);
  const imports = metafile.inputs[file].imports;
  for (const imported of imports) {
    const { path: dependency, external, kind } = imported;
    if (!external) visit(dependency);
    if (!external && isBuildSourcePath(file) && !isBuildSourcePath(dependency))
      problems.add(`Unrecorded build input: ${file} -> ${dependency}`);
    const stagedProblem = stagedRuntimeImportProblem(file, imported);
    if (stagedProblem) problems.add(stagedProblem);
    if (file.startsWith("src/ui/")) {
      const allowed = external
        ? browserPackages.has(dependency) ||
          (kind === "url-token" && dependency.startsWith("data:"))
        : dependency.startsWith("src/ui/") || browserDomain.has(dependency) || desktopContracts.has(dependency);
      if (!allowed) problems.add(`Renderer import: ${file} -> ${dependency}`);
    }
    if (
      (browserDomain.has(file) || file === "src/bridge/planning.mjs") &&
      (external || (!browserDomain.has(dependency) &&
        !(file === "src/bridge/planning.mjs" && dependency === "src/bridge/model-profiles.json")))
    )
      problems.add(`Domain import: ${file} -> ${dependency}`);
    if (desktopContracts.has(file))
      problems.add(`Desktop contract must be independent: ${file} -> ${dependency}`);
    if (desktopQaSuites.has(file) && dependency.startsWith("src/bridge/") &&
        !desktopQaHarnessImports.has(dependency))
      problems.add(`Desktop QA must load bridge modules from its target: ${file} -> ${dependency}`);
    if (
      !external &&
      dependency === "src/bridge/journal-index.mjs" &&
      file !== "src/bridge/journal.mjs"
    )
      problems.add(`Private journal index: ${file} -> ${dependency}`);
    if (file.startsWith("src/")) {
      const rule = privateProductionModules.find(({ modules }) => modules.includes(dependency));
      if (rule && !rule.consumers.includes(file))
        problems.add(`${rule.label}: ${file} -> ${dependency}`);
    }
  }
  active.delete(file);
  visited.add(file);
}

for (const [file, { imports }] of inputs) {
  visit(file);
  if (showGraph) {
    const dependencies = imports.filter((item) => !item.external);
    console.log(`${file} -> ${dependencies.map((item) => item.path).join(", ")}`);
  }
}

if (problems.size) {
  console.error([...problems].join("\n"));
  process.exitCode = 1;
} else {
  console.log(`Architecture checks passed for ${inputs.length} repository inputs`);
}
