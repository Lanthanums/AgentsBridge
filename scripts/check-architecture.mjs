import { posix } from "node:path";
import { parseArgs } from "node:util";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { projectRoot } from "../src/bridge/discover.mjs";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { analyzeDependencies } from "./dependency-graph.mjs";
import { powerShellInputs } from "./powershell-imports.mjs";
import { inspectTypeContracts } from "./type-contracts.mjs";
import {
  avatarPreviewInputs, desktopInputScripts, isSourceModule, isTestEntry, isTypeTest,
  nativeFixtureSource, referencePreviewEntry, rendererInputs,
} from "./source-files.mjs";
import { nativeBuildInputs } from "./build-native.mjs";
import { isBuildSourcePath } from "./build-stamp.mjs";
import { checkRuntimeSpecifiers, moduleInputs, preloadSource, stagedRuntimeImportProblem } from "./staged-runtime-imports.mjs";

/** @typedef {import("./dependency-graph.mjs").GraphImport} GraphImport */
const browserDomain = new Set([
  "src/bridge/agents.mjs",
  "src/bridge/artifact-events.mjs",
  "src/bridge/attempt-usage.mjs",
  "src/bridge/budget.mjs",
  "src/bridge/collaboration-events.mjs",
  "src/bridge/command-events.mjs",
  "src/bridge/completion.mjs",
  "src/bridge/cursor-models.mjs",
  "src/bridge/fifo-map.mjs",
  "src/bridge/history-paging.mjs",
  "src/bridge/json-object.mjs",
  "src/bridge/message-events.mjs",
  "src/bridge/participant-events.mjs",
  "src/bridge/review-events.mjs",
  "src/bridge/task-events.mjs",
  "src/bridge/usage-events.mjs",
]);
const browserPackages = new Set(["react", "react-dom/client", "react/jsx-runtime", "reicon-react", "@fontsource-variable/geist"]);
const desktopContracts = new Set([
  "src/desktop/request-contract.mjs",
  "src/desktop/event-updates.mjs",
]);
// Desktop code can share pure rules and these host utilities. Services
// such as the bridge client with a specific owner use privateModuleRules.
const desktopBridgeUtilities = new Set([
  "src/bridge/abortable-read.mjs",
  "src/bridge/artifact-files.mjs",
  "src/bridge/content-blobs.mjs",
  "src/bridge/discover.mjs",
  "src/bridge/event-envelope.mjs",
  "src/bridge/file-publication.mjs",
  "src/bridge/publication-recovery.mjs",
  "src/bridge/local-pipe.mjs",
  "src/bridge/native-helpers.mjs",
  "src/bridge/paths.mjs",
  "src/bridge/runtime-descriptor.mjs",
  "src/bridge/system-errors.mjs",
]);
const desktopTarget = "scripts/desktop-qa-target.mjs";
const desktopReplay = "scripts/desktop-qa-replay.mjs";
// These probe callbacks run inside Electron, outside the script's module scope.
const probeBuiltins = new Map([
  ["scripts/desktop-qa-close.mjs", ["node:fs/promises", "node:module"]],
  ["scripts/desktop-qa-geometry.mjs", ["node:fs"]],
]);
const desktopQaSuites = new Map([
  [desktopReplay, desktopTarget],
  ["scripts/verify-avatar-app.mjs", desktopReplay],
  ["scripts/verify-resilience-ui.mjs", desktopReplay],
  ["scripts/verify-ui.mjs", desktopTarget],
  ["scripts/verify-ui-live.mjs", desktopTarget],
  ["scripts/verify-paging-ui.mjs", desktopTarget],
]);
const desktopQaHarnessImports = new Set(["src/bridge/client.mjs", "src/bridge/discover.mjs", "src/bridge/entrypoint.mjs"]);
const desktopQaTargetServices = new Set([
  "src/bridge/daemon.mjs",
  "src/bridge/engine.mjs",
  "src/bridge/journal.mjs",
  "src/bridge/ui-launcher.mjs",
  "src/bridge/process.mjs",
]);

// Suites select a target once. Follow the entire runtime graph so moving
// a local launcher or worker import into a helper cannot change that target.
// Shared utilities and type-only references never start a second runtime.
/** @param {import("./dependency-graph.mjs").ModuleGraph} graph @param {Set<string>} problems */
function checkDesktopQa(graph, problems) {
  const reachable = new Set(desktopQaSuites.keys());
  for (const file of reachable) {
    const imports = graph[file]?.imports;
    if (!imports) continue;
    const owner = desktopQaSuites.get(file);
    if (owner && !imports.some(({ path, kind }) => path === owner && kind !== "type"))
      problems.add(`Desktop QA missing target resolution: ${file}`);
    for (const { path, external, kind } of imports) {
      if (external) {
        if (kind !== "type" && (path === "electron" || path.startsWith("electron/")))
          problems.add(`Desktop QA must use the selected executable: ${file}`);
        continue;
      }
      const direct = owner && path.startsWith("src/bridge/") && !desktopQaHarnessImports.has(path);
      const service = desktopQaTargetServices.has(path) || path.startsWith("src/bridge/adapters/");
      if (direct || (kind !== "type" && service))
        problems.add(`Desktop QA must load bridge modules from its target: ${file} -> ${path}`);
      else if (kind !== "type") reachable.add(path);
    }
  }
  return reachable;
}

// A harness may use its own helpers and integration-level modules. Keep
// bridge discovery and configuration separate from the live engine and UI.
const integrationBridge = new Set([
  "src/bridge/agents.mjs", "src/bridge/discover.mjs", "src/bridge/entrypoint.mjs",
  "src/bridge/file-publication.mjs", "src/bridge/json-object.mjs",
  "src/bridge/system-errors.mjs", "src/bridge/version.mjs",
]);
const handshake = "integration/mesh-smoke.mjs";

/** @param {string} file @param {GraphImport} imported */
function integrationImportAllowed(file, { path: dependency, external, kind }) {
  if (external) {
    if (kind === "type" || !/^(?:node:)?child_process$/.test(dependency)) return true;
    return file === "integration/smoke-rpc.mjs";
  }
  if (dependency.startsWith("integration/")) {
    const [, owner, nested] = dependency.split("/");
    return !nested || file.startsWith("integration/" + owner + "/");
  }
  if (dependency === "src/bridge/process-transport.mjs") return file === "integration/smoke-rpc.mjs";
  if (dependency === "src/bridge/client.mjs" || dependency === "src/bridge/launch-environment.mjs")
    return file === handshake;
  return integrationBridge.has(dependency);
}

/**
 * @typedef {{
 *   label: string, modules: string[], consumers: string[],
 *   typeConsumers?: string[], repositoryWide?: boolean
 * }} PrivateRule
 * @type {PrivateRule[]}
 */
const privateModuleRules = [
  {
    label: "Private journal source",
    modules: ["src/bridge/journal-source.mjs"],
    consumers: ["src/bridge/journal-index.mjs"],
    repositoryWide: true,
  },
  {
    label: "Private journal index",
    modules: ["src/bridge/journal-index.mjs"],
    consumers: ["src/bridge/journal.mjs"],
    repositoryWide: true,
  },
  {
    label: "Private note section",
    modules: [
      "src/ui/CollaborationCanvas.tsx",
      "src/ui/CompactView.tsx",
      "src/ui/Deliveries.tsx",
      "src/ui/DetailPanel.tsx",
      "src/ui/NoteHeader.tsx",
      "src/ui/RoundReview.tsx",
      "src/ui/SettingsMenu.tsx",
      "src/ui/TaskDialog.tsx",
    ],
    consumers: ["src/ui/App.tsx"],
  },
  {
    label: "Private note projection",
    modules: ["src/ui/model.ts"],
    consumers: ["src/ui/collaboration-feed.ts"],
  },
  {
    label: "Private daemon service",
    modules: [
      "src/bridge/engine.mjs",
      "src/bridge/journal.mjs",
      "src/bridge/ui-launcher.mjs",
      "src/bridge/bridge-access.mjs",
    ],
    consumers: ["src/bridge/daemon.mjs"],
    typeConsumers: ["src/bridge/bridge-rpc.mjs"],
  },
  {
    label: "Private daemon service",
    modules: [
      "src/bridge/bridge-rpc.mjs",
      "src/bridge/event-subscriptions.mjs",
      "src/bridge/loopback.mjs",
      "src/bridge/rpc-http.mjs",
    ],
    consumers: ["src/bridge/daemon.mjs"],
  },
  {
    label: "Private engine runtime",
    modules: [
      "src/bridge/artifact-operations.mjs",
      "src/bridge/budget-runtime.mjs",
      "src/bridge/collaboration-cache.mjs",
      "src/bridge/collaboration-start.mjs",
      "src/bridge/deliverables.mjs",
      "src/bridge/task-admission.mjs",
      "src/bridge/task-observer.mjs",
      "src/bridge/task-outcomes.mjs",
      "src/bridge/task-scheduler.mjs",
      "src/bridge/task-waiters.mjs",
      "src/bridge/terminal-state.mjs",
      "src/bridge/worker-runtime.mjs",
    ],
    consumers: ["src/bridge/engine.mjs"],
  },
  {
    label: "Private engine runtime",
    modules: ["src/bridge/task-activity.mjs"],
    consumers: ["src/bridge/engine.mjs"],
    typeConsumers: ["src/bridge/task-observer.mjs"],
  },
  {
    label: "Private workspace access",
    modules: ["src/bridge/workspace.mjs"],
    consumers: [
      "src/bridge/engine.mjs",
      "src/bridge/collaboration-start.mjs",
      "src/bridge/task-admission.mjs",
    ],
  },
  {
    label: "Private worker observation buffers",
    modules: ["src/bridge/task-commands.mjs", "src/bridge/task-output.mjs"],
    consumers: ["src/bridge/task-observer.mjs"],
  },
  {
    label: "Worker construction",
    modules: ["src/bridge/adapters/index.mjs"],
    consumers: ["src/bridge/daemon.mjs", "src/bridge/engine.mjs"],
  },
  {
    label: "Worker adapter factory",
    modules: [
      "src/bridge/adapters/codex.mjs",
      "src/bridge/adapters/cursor.mjs",
      "src/bridge/adapters/acp.mjs",
    ],
    consumers: ["src/bridge/adapters/index.mjs"],
  },
  {
    label: "DSH resume verification",
    modules: ["src/bridge/adapters/dsh.mjs"],
    consumers: ["src/bridge/adapters/acp-session.mjs"],
  },
  {
    label: "Kimi mode negotiation",
    modules: ["src/bridge/adapters/kimi.mjs"],
    consumers: ["src/bridge/adapters/acp.mjs"],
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
    label: "Bridge client ownership",
    modules: ["src/bridge/client.mjs"],
    consumers: ["src/bridge/mcp.mjs", "src/desktop/desktop-transport.mjs"],
  },
  {
    label: "Desktop transport ownership",
    modules: ["src/desktop/desktop-transport.mjs"],
    consumers: ["src/desktop/main.mjs"],
    typeConsumers: [
      "src/desktop/desktop-reads.mjs",
      "src/desktop/live-subscription.mjs",
      "src/desktop/collaboration-session.mjs",
    ],
  },
  {
    label: "Desktop reply ownership",
    modules: ["src/desktop/desktop-replies.mjs"],
    consumers: ["src/desktop/desktop-reads.mjs", "src/desktop/history-directory.mjs"],
  },
  {
    label: "Private desktop session service",
    modules: [
      "src/desktop/desktop-reads.mjs",
      "src/desktop/history-directory.mjs",
      "src/desktop/live-subscription.mjs",
      "src/desktop/replay.mjs",
    ],
    consumers: ["src/desktop/collaboration-session.mjs"],
  },
  {
    label: "Private desktop service",
    modules: ["src/desktop/collaboration-session.mjs"],
    consumers: ["src/desktop/main.mjs", "tests/fixtures/desktop-session.mjs"],
    typeConsumers: ["tests/node/desktop.types.ts"],
    repositoryWide: true,
  },
  {
    label: "Private desktop service",
    modules: ["src/desktop/window-controller.mjs"],
    consumers: ["src/desktop/main.mjs"],
  },
  {
    label: "Private desktop service",
    modules: ["src/desktop/ipc-host.mjs", "src/desktop/window-profile.mjs"],
    consumers: ["src/desktop/main.mjs"],
    typeConsumers: ["src/desktop/window-controller.mjs"],
  },
  {
    label: "Private window controller service",
    modules: [
      "src/desktop/window-drag.mjs",
      "src/desktop/window-geometry.mjs",
      "src/desktop/window-presentation.mjs",
    ],
    consumers: ["src/desktop/window-controller.mjs"],
  },
  {
    label: "Model catalog boundary",
    modules: ["src/bridge/execution-options.mjs"],
    consumers: ["src/bridge/daemon.mjs", "src/bridge/adapters/cursor.mjs"],
  },
  {
    label: "Private model catalog source",
    modules: ["src/bridge/model-catalog-source.mjs"],
    consumers: ["src/bridge/execution-options.mjs"],
    repositoryWide: true,
  },
  {
    label: "ACP session boundary",
    modules: ["src/bridge/adapters/acp-session.mjs"],
    consumers: ["src/bridge/adapters/acp.mjs"],
  },
  {
    label: "ACP configuration boundary",
    modules: ["src/bridge/adapters/acp-configuration.mjs"],
    consumers: ["src/bridge/adapters/acp-session.mjs", "src/bridge/model-catalog-source.mjs"],
  },
  {
    label: "ACP adapter boundary",
    modules: ["src/bridge/adapters/acp-profile.mjs"],
    consumers: ["src/bridge/adapters/acp.mjs", "src/bridge/model-catalog-source.mjs"],
    typeConsumers: ["src/bridge/adapters/acp-session.mjs"],
  },
  {
    label: "Codex profile and model list boundary",
    modules: ["src/bridge/adapters/codex-profile.mjs", "src/bridge/adapters/codex-models.mjs"],
    consumers: ["src/bridge/adapters/codex.mjs", "src/bridge/model-catalog-source.mjs"],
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
    consumers: ["src/bridge/adapters/acp-session.mjs", "src/bridge/adapters/codex-models.mjs"],
  },
  {
    label: "Native drag monitor boundary",
    modules: ["src/desktop/native-drag-monitor.mjs"],
    consumers: ["src/desktop/window-drag.mjs"],
  },
  {
    label: "Line framing boundary",
    modules: ["src/bridge/line-framing.mjs"],
    consumers: ["src/bridge/event-stream-client.mjs", "src/bridge/process-transport.mjs", "src/desktop/native-drag-monitor.mjs"],
  },
];
/** @type {Map<string, PrivateRule>} */
const privateOwners = new Map();
for (const rule of privateModuleRules) {
  for (const file of rule.modules) {
    if (privateOwners.has(file)) throw new Error(`Conflicting private module owners: ${file}`);
    privateOwners.set(file, rule);
  }
}

// An authorization is justified only by a direct dependency of that kind.
// Type-only users do not need permission to execute a private module.
/** @param {import("./dependency-graph.mjs").ModuleGraph} graph */
export function unusedPrivateImports(graph) {
  /** @type {string[]} */
  const unused = [];
  for (const [target, { consumers, typeConsumers }] of privateOwners) {
    /** @param {string} owner @param {"runtime" | "type"} kind */
    function check(owner, kind) {
      const used = graph[target] && graph[owner]?.imports.some(edge =>
        !edge.external && edge.path === target && (edge.kind === "type" ? "type" : "runtime") === kind,
      );
      if (!used) unused.push(`Unused private ${kind} import: ${owner} -> ${target}`);
    }
    for (const owner of consumers) check(owner, "runtime");
    for (const owner of typeConsumers ?? []) check(owner, "type");
  }
  return unused;
}

const domainTypes = new Set([
  "src/model-catalog.d.ts",
  "src/projection.d.ts",
  "src/session-requests.d.ts",
  "src/bridge/event-envelope.mjs",
  "src/bridge/routing.mjs",
]);
const desktopApi = "src/desktop/renderer-api.d.ts";
// Test fixtures open independent databases to exercise recovery and lock contention.
const sqliteOwners = new Set(["src/bridge/journal-index.mjs", "scripts/output-lock.mjs"]);

// Rules that depend on the resolved target. Test suites still respect
// repository-wide private owners, even when using type-only imports.
/**
 * @param {string} file @param {GraphImport} imported
 * @param {boolean} domainInput @param {boolean} script
 */
function ownershipProblem(file, { path: dependency, external, kind }, domainInput, script) {
  const test = file.startsWith("tests/");
  if (external) {
    // Test-only hooks and databases cannot travel into a script through its helpers.
    if (test && (!script || kind === "type")) return;
    if (dependency === "node:sqlite" && !sqliteOwners.has(file)) return "Unmanaged script database";
    if (dependency === "node:test" || dependency.startsWith("node:test/")) return "Test dependency";
    return;
  }
  if (dependency.startsWith("tests/")) {
    // Cases belong to the runner or compiler. A fixture must not re-export
    // them into a verification script or register a suite a second time.
    if (isTestEntry(dependency)) return "Test dependency";
    const fixture = file.startsWith("scripts/verify-") && dependency.startsWith("tests/fixtures/");
    if (!test && !fixture) return "Test dependency";
  }
  const rule = privateOwners.get(dependency);
  if (rule && (rule.repositoryWide || file.startsWith("src/"))) {
    if (rule.consumers.includes(file) || (kind === "type" && rule.typeConsumers?.includes(file))) return;
    return rule.label;
  }
  if (file.startsWith("src/desktop/") && (
    dependency.startsWith("native/") ||
    (dependency.startsWith("src/bridge/") && !domainInput && !desktopBridgeUtilities.has(dependency))
  )) return "Desktop host import";
  return;
}

/**
 * @param {string} file @param {GraphImport[]} imports
 * @param {{ declared: ReadonlySet<string>, referenced: Set<string> }} packages @param {Set<string>} problems
 * @param {boolean} script
 */
function checkImports(file, imports, packages, problems, script) {
  const integration = file.startsWith("integration/");
  if (integration && file.endsWith("/smoke.mjs") &&
      !imports.some(({ path, kind }) => path === handshake && kind !== "type"))
    problems.add(`Integration smoke missing shared handshake: ${file}`);
  const domain = browserDomain.has(file) || domainTypes.has(file) || file === "src/bridge/planning.mjs";
  for (const imported of imports) {
    const { path: dependency, external, kind } = imported;
    const typeOnly = kind === "type";
    if (integration && !integrationImportAllowed(file, imported))
      problems.add(`Integration import: ${file} -> ${dependency}`);
    if (external && kind !== "url-token" && !isBuiltin(dependency)) {
      const name = dependency.split("/", dependency.startsWith("@") ? 2 : 1).join("/");
      packages.referenced.add(name);
      if (!typeOnly && !packages.declared.has(name)) problems.add(`Undeclared package: ${file} -> ${name}`);
    }
    if (!typeOnly) {
      if (!external && isBuildSourcePath(file) && !isBuildSourcePath(dependency))
        problems.add(`Unrecorded build input: ${file} -> ${dependency}`);
      const stagedProblem = kind !== "file" && stagedRuntimeImportProblem(file, imported);
      if (stagedProblem) problems.add(stagedProblem);
    } else if (!external) {
      const bridgeInput = dependency.startsWith("src/bridge/") || domainTypes.has(dependency);
      if (file.startsWith("src/bridge/") && !domain && !bridgeInput)
        problems.add(`Bridge type import: ${file} -> ${dependency}`);
      if (file.startsWith("src/desktop/") && file !== desktopApi && !bridgeInput && !dependency.startsWith("src/desktop/"))
        problems.add(`Desktop type import: ${file} -> ${dependency}`);
      if (file.startsWith("native/") && dependency.startsWith("src/"))
        problems.add(`Native type import: ${file} -> ${dependency}`);
    }
    const domainInput = browserDomain.has(dependency) || (typeOnly && domainTypes.has(dependency));
    if (file.startsWith("src/ui/")) {
      const allowed = external
        ? browserPackages.has(dependency) ||
          (kind === "url-token" && dependency.startsWith("data:"))
        : dependency.startsWith("src/ui/") || domainInput || desktopContracts.has(dependency) ||
          (typeOnly && dependency === desktopApi);
      if (!allowed) problems.add(`Renderer import: ${file} -> ${dependency}`);
    }
    const planningProfile = file === "src/bridge/planning.mjs" && dependency === "src/bridge/model-profiles.json";
    if (domain && (external || (!domainInput && !planningProfile)))
      problems.add(`Domain import: ${file} -> ${dependency}`);
    if (file === desktopApi && !domainInput && !desktopContracts.has(dependency) &&
        !(typeOnly && dependency === "src/desktop/ipc-contract.mjs"))
      problems.add(`Desktop API import: ${file} -> ${dependency}`);
    if (desktopContracts.has(file))
      problems.add(`Desktop contract must be independent: ${file} -> ${dependency}`);
    const violation = ownershipProblem(file, imported, domainInput, script);
    if (violation) problems.add(`${violation}: ${file} -> ${dependency}`);
  }
}

// Script dependencies must come from their parsers. Add only ordinary
// non-module inputs as leaves, without hiding missing sources.
/** @param {import("./dependency-graph.mjs").ModuleGraph} graph @param {string} owner @param {string[]} paths */
function addFileInputs(graph, owner, paths) {
  const consumer = graph[owner];
  if (!consumer) throw new Error("Missing dependency owner: " + owner);
  for (const path of paths) {
    if (!graph[path] && !isSourceModule(path) && !path.endsWith(".ps1") &&
        lstatSync(path, { throwIfNoEntry: false })?.isFile())
      graph[path] = { imports: [] };
    consumer.imports.push({ kind: "file", path, external: false });
  }
}

// Both graph formats expose each internal target once, preserving import order.
/** @param {GraphImport[]} imports */
function graphTargets(imports) {
  const runtime = new Set();
  const type = new Set();
  for (const edge of imports) {
    if (!edge.external) (edge.kind === "type" ? type : runtime).add(edge.path);
  }
  return { runtime: [...runtime], type: [...type] };
}

if (isDirectRun(import.meta)) {
  const { values: { graph: showGraph, "graph-json": jsonGraph, affected } } = parseArgs({
    options: {
      graph: { type: "boolean" },
      "graph-json": { type: "boolean" },
      affected: { type: "string", multiple: true },
    },
  });
  if (jsonGraph && (showGraph || affected)) throw new Error("Use --graph-json separately");
  if (showGraph && affected) throw new Error("Use --graph and --affected separately");
  const changes = affected?.map(file => posix.normalize(file.replaceAll("\\", "/")));
  /** @type {unknown} */
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  if (!isJsonObject(manifest)) throw new Error("Invalid package.json");
  /** @type {Set<string>} */
  const declaredPackages = new Set();
  for (const key of ["dependencies", "devDependencies"]) {
    const group = manifest[key];
    if (group === undefined) continue;
    if (!isJsonObject(group) || Object.values(group).some((value) => typeof value !== "string"))
      throw new Error(`Invalid package.json ${key}`);
    for (const name of Object.keys(group)) declaredPackages.add(name);
  }

  const modules = await moduleInputs(process.cwd(), ["src", "native", "scripts", "integration", "tests"]);
  const { graph, problems, scripts, pathHints, ambientPackages } = inspectTypeContracts(modules, {
    testPaths: Boolean(affected || jsonGraph),
  });
  Object.assign(graph, powerShellInputs(process.cwd()));
  // External fixtures provide their own sources and recipes.
  const ownProject = realpathSync.native(".") === realpathSync.native(projectRoot);
  if (ownProject) {
    addFileInputs(graph, "scripts/build-native.mjs", nativeBuildInputs.map(input => input.path));
    addFileInputs(graph, "tests/fixtures/native-helper.mjs",
      nativeBuildInputs.map(({ helper }) => nativeFixtureSource(helper.name)));
    addFileInputs(graph, "scripts/build.mjs", [preloadSource, ...Object.values(rendererInputs)]);
    addFileInputs(graph, "scripts/build-avatar-preview.mjs", Object.values(avatarPreviewInputs));
    addFileInputs(graph, "scripts/verify-reference-preview.mjs", [referencePreviewEntry]);
    if (process.platform === "win32")
      addFileInputs(graph, "scripts/desktop-qa-input.mjs", Object.values(desktopInputScripts));
  }
  const packages = { declared: declaredPackages, referenced: new Set(ambientPackages) };
  const inputs = Object.entries(graph).sort(([a], [b]) =>
    a.localeCompare(b, "en"),
  );

  const dependencies = analyzeDependencies(graph, changes);
  for (const problem of dependencies.problems) problems.add(problem);
  const desktopQa = checkDesktopQa(graph, problems);
  for (const [file, { imports }] of inputs) {
    // Only the target selector can import code from the selected application.
    if (desktopQa.has(file) && isSourceModule(file) && !isBuildSourcePath(file) &&
        (file.startsWith("scripts/") || file.startsWith("tests/")))
      checkRuntimeSpecifiers(file, {
        loader: file === desktopTarget ? "import" : undefined,
        builtins: probeBuiltins.get(file),
      });
    checkImports(file, imports, packages, problems, scripts.has(file));
    if (showGraph) {
      const { runtime, type } = graphTargets(imports);
      console.log(`${file} -> ${runtime.join(", ")}`);
      if (type.length) console.log(`${file} -types-> ${type.join(", ")}`);
    }
  }

  // External fixtures may supply only part of the graph. In this repository
  // every direct package has a source import or a configured type consumer.
  if (ownProject) {
    for (const problem of unusedPrivateImports(graph)) problems.add(problem);
    for (const name of packages.declared)
      if (!packages.referenced.has(name)) problems.add(`Unreferenced package: ${name}`);
  }

  pathHints.sort((a, b) => a.test.localeCompare(b.test, "en") || a.line - b.line);
  if (problems.size) {
    console.error([...problems].join("\n"));
    process.exitCode = 1;
  } else if (jsonGraph) {
    const files = Object.fromEntries(inputs.map(([file, { imports }]) => [file, graphTargets(imports)]));
    console.log(JSON.stringify({
      files,
      pathHints: pathHints.filter(({ file }) => Object.hasOwn(graph, file)),
    }, null, 2));
  } else if (affected) {
    const { changed, runtime, typeOnly } = dependencies;
    const impacted = new Set([...changed, ...runtime.keys(), ...typeOnly.keys()]);
    const tests = [...impacted].filter(isTestEntry).sort();
    console.log(JSON.stringify({
      changed,
      runtime: Object.fromEntries(runtime),
      typeOnly: Object.fromEntries(typeOnly),
      tests: tests.filter(file => !isTypeTest(file)),
      typeTests: tests.filter(isTypeTest),
      pathHints: pathHints.filter(({ test, file }) => impacted.has(file) && !impacted.has(test)),
    }, null, 2));
  } else {
    console.log(`Architecture checks passed for ${inputs.length} repository inputs`);
  }
}
