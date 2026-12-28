// One valid project is checked first, then changed in place. The CLI and
// the package verifier must see the same inputs. Keep the expected reports
// independent of the production policies and their formatting helpers.
export function writeValidProject(write) {
  for (const file of [
    "integration/b/plan.mjs", "src/bridge/discover.mjs", "native/process-tree.mjs",
    "src/desktop/window.mjs", "src/bridge/line-framing.mjs", "src/bridge/client.mjs",
    "src/desktop/desktop-replies.mjs", "src/desktop/live-subscription.mjs",
    "src/desktop/history-directory.mjs", "src/desktop/ipc-host.mjs", "src/desktop/window-profile.mjs",
    "src/desktop/window-presentation.mjs", "src/desktop/window-geometry.mjs",
    "src/desktop/ipc-contract.mjs", "src/bridge/runtime-descriptor.mjs",
    "src/bridge/model-catalog-source.mjs", "src/bridge/journal-source.mjs", "src/bridge/task-activity.mjs",
    "src/bridge/task-waiters.mjs", "src/bridge/workspace.mjs", "src/bridge/terminal-state.mjs",
    "src/bridge/collaboration-cache.mjs",
    "src/bridge/task-output.mjs", "src/bridge/task-commands.mjs", "src/ui/delivery-presentation.ts",
    "src/ui/model.ts",
  ]) write(file, "export {};");

  // Tools and integration
  write("package.json", JSON.stringify({
    type: "module", imports: { "#bridge/*": "./src/bridge/*" },
    dependencies: { react: "1" }, devDependencies: { electron: "1", "@suite/test": "1" },
  }));
  write("tests/fixtures/hooks.mjs", [
    'import "node:test"; import "node:sqlite"; export const sample = 1;',
    'export function configure() { return { ...process.env, MODE: "local" }; }',
    'export function observe(page) { return page.screenshot(); }',
  ].join("\n"));
  write("tests/fixtures/data.mjs", [
    '/** @typedef {typeof import("./hooks.mjs").sample} Sample */',
    'export const sample = 1;',
  ].join("\n"));
  write("tests/hooks.test.mjs", 'import "node:test"; import "./fixtures/data.mjs"; import "./fixtures/hooks.mjs";');
  write("scripts/verify-sample.mjs", 'import "../tests/fixtures/data.mjs";');
  write("scripts/predicate.mjs", "page.waitForFunction((() => document.title));");
  write("scripts/desktop-qa-interaction.mjs", "BrowserWindow.getAllWindows().map(w => w.getBounds());");
  write("scripts/browser-run.mjs", 'page.screenshot(); panel.screenshot({ animations: "disabled" });');
  write("scripts/shot.mjs", 'captureScreenshot(page); saveScreenshot(panel, target);');
  write("scripts/inspect.mjs", 'chromium.executablePath(); chromium.connectOverCDP(endpoint); _electron.launch();');
  write("integration/shared.mjs", 'import "../src/bridge/discover.mjs";');
  write("integration/a/install.mjs", 'import "../shared.mjs";');
  write("integration/b/install.mjs", 'import "./plan.mjs"; import "../shared.mjs";');
  write("integration/mesh-smoke.mjs", 'import "../src/bridge/client.mjs";');
  write("integration/a/smoke.mjs", 'import "../mesh-smoke.mjs";');
  write("src/bridge/adapters/acp-profile.mjs", "export const profile = 1;");
  write("src/bridge/adapters/acp-session.mjs", '/** @typedef {import("./acp-profile.mjs").AcpCapabilities} Capabilities */\nexport {};');
  write("scripts/verification-run.mjs", 'process.env[key] = value; delete process.env[key];');
  write("scripts/environment.mjs", 'const enabled = process.env.OK === "1"; const child = { ...process.env };');
  write("scripts/observe.mjs", 'const trace = globalThis.dragTrace; Object.assign(record, { trace });');
  write("scripts/shadow.mjs", [
    'import { env as settings } from "node:process";',
    'const copy = { ...settings }; copy.VALUE = enabled;',
    'function configure(settings) { settings.KEY = "local"; }',
    'const root = globalThis; const snapshot = root.info;',
    'const target = fixture.globalThis; target.hook = fn;',
    'const state = runner.settings; delete state.NAME;',
    'function local(process, globalThis) { process.env.MODE = "local"; globalThis.test = 1; }',
    'const x = y; const y = x; Object.assign(x, other);',
  ].join("\n"));
  write("scripts/allowed.mjs", 'const { launch } = electron; const stop = child.kill; t.mock.method(fs, "mkdtempSync");');
  write("tests/example.mjs", 'export const sample = "fs.mkdtempSync(temporary)";');
  write("tests/runtime.mjs", 'import "node:path"; import "@suite/test/config"; import "react/jsx-runtime";');
  write("scripts/output-lock.mjs", 'import { DatabaseSync } from "node:sqlite";');
  write("tests/direct-database.mjs", 'import { DatabaseSync } from "node:sqlite";');
  write("tests/copy.mjs", 'import { cpSync } from "node:fs"; cpSync(a, b);');
  write("scripts/artifact-files.mjs", 'import { copyFileSync } from "fs"; copyFileSync(a, b, exclusive);');
  write("scripts/similar.mjs", [
    'import { promises } from "node:fs"; editor.promises.copyFile(a, b); board.cp();',
    'editor.fs.copyFile(a, b); editor.chromium.launch(); editor.process.kill();',
    'function local(globalThis, global) { globalThis.process.kill(pid); global.process.kill(pid); }',
  ].join("\n"));
  write("tests/child.test.mjs", 'class Fixture { close() { this.process.kill(); } }');

  // Host and desktop
  write("src/bridge/runtime.mjs", 'import "../../native/process-tree.mjs";');
  write("src/desktop/desktop-transport.mjs", 'import "#bridge/client.mjs";\n/** @typedef {import("../session-requests").Request} Request */');
  write("src/desktop/desktop-reads.mjs", [
    'import "./desktop-replies.mjs";',
    '/** @typedef {import("./desktop-transport.mjs").DesktopTransport} Port */',
    'export {};',
  ].join("\n"));
  write("src/desktop/collaboration-session.mjs", [
    'import "./desktop-reads.mjs";',
    'import "./live-subscription.mjs";',
    'import "./history-directory.mjs";',
  ].join(" "));
  write("src/desktop/window-controller.mjs", [
    'import "./window-drag.mjs"; import "./window-geometry.mjs"; import "./window-presentation.mjs";',
    '/** @typedef {import("./ipc-host.mjs").Handlers} Actions */',
    '/** @typedef {import("./window-profile.mjs").SavedMode} Mode */',
  ].join("\n"));
  write("src/desktop/window-drag.mjs", 'import "./native-drag-monitor.mjs";');
  write("src/desktop/native-drag-monitor.mjs", 'import "#bridge/line-framing.mjs";');
  write("src/desktop/preload.mjs", 'import "electron"; import "./ipc-contract.mjs";');
  write("src/desktop/main.mjs", [
    'import "electron";',
    'import "./window.mjs";',
    'import "./window-controller.mjs";',
    'import "./desktop-transport.mjs";',
    'import "./collaboration-session.mjs";',
    'import "#bridge/runtime-descriptor.mjs";',
  ].join(" "));
  write("scripts/mesh.mjs", 'import "node:fs"; import "../src/bridge/runtime.mjs";');
  write("scripts/scoped-send.mjs", 'import "../src/bridge/runtime.mjs";');

  // Bridge services
  write("src/bridge/execution-options.mjs", 'import "./model-catalog-source.mjs";');
  write("src/bridge/bridge-rpc.mjs", '/** @typedef {import("./engine.mjs").Engine} Engine */\nexport const rpc = 1;');
  write("src/bridge/journal.mjs", 'import "./journal-index.mjs";');
  write("src/bridge/journal-index.mjs", 'import "./journal-source.mjs"; import "node:sqlite";');
  write("src/bridge/collaboration-start.mjs", 'import "./workspace.mjs";');
  write("src/bridge/engine.mjs", [
    'import "./task-activity.mjs";',
    'import "./task-waiters.mjs";',
    'import "./collaboration-start.mjs";',
    'import "./collaboration-cache.mjs";',
    'import "./terminal-state.mjs";',
    'import "./task-observer.mjs";',
  ].join(" "));
  write("src/bridge/task-observer.mjs", [
    'import "./task-output.mjs"; import "./task-commands.mjs";',
    '/** @typedef {import("./task-activity.mjs").TaskActivity} Activity */',
  ].join("\n"));
  write("tests/engine.test.mjs", 'import "../src/bridge/task-activity.mjs";');

  // Renderer and shared declarations
  write("src/bridge/event-envelope.mjs", "export function createEvent() {}");
  write("src/ui/journal.ts", 'import { type createEvent } from "../bridge/event-envelope.mjs"; export type Entry = ReturnType<typeof createEvent>;');
  write("src/projection.d.ts", "export type Round = { id: string };");
  write("src/session-requests.d.ts", 'import type { Round } from "./projection"; export type Request = Pick<Round, "id">;');
  write("src/desktop/renderer-api.d.ts", 'export type { Round } from "../projection"; export type Args = typeof import("./ipc-contract.mjs");');
  write("src/bridge/task-events.mjs", '/** @typedef {import("../projection").Round} Round */\nexport const task = 1;');
  write("src/ui/round.ts", [
    'import type { Round } from "../desktop/renderer-api";',
    'import type { ComponentProps } from "react";',
    'export type Row = Round & ComponentProps<"li">;',
  ].join("\n"));
  write("src/ui/Deliveries.tsx", 'import "./delivery-presentation";');
  write("src/ui/CompactView.tsx", 'import "./delivery-presentation";');
  write("src/ui/App.tsx", 'import "./Deliveries"; import "./CompactView";');
  write("src/ui/main.tsx", 'const api = window.bridge;');
  write("src/ui/injected.ts", 'export function read(service) { return service.bridge ?? service.window.bridge; } // window.bridge');
  write("src/ui/collaboration-feed.ts", 'import "./model.ts";');
  write("src/bridge/agents.mjs", '/** @param {"any" | "one"} value */\nexport function option(value) { return value; }');
  write("src/ui/typed.ts", 'export type Choice = { any: "any" }; // any in a comment');
  write("src/ui/literals.tsx", 'export const label = "// @ts-ignore"; export const sample = `\n// @ts-ignore\n// @ts-nocheck`;');
  write("src/bridge/checked.mjs", "// @ts-nocheck\n// @ts-check\nexport const value = 1;");
  write("tests/good.types.ts", "// @ts-expect-error A number cannot be a string.\nexport const name: string = 1;");
  write("tests/node/host.types.ts", "// @ts-expect-error A boolean cannot be a string.\nexport const value: string = true;");
  write("src/ui/ambient.d.ts", "declare type LocalName = string;");
  write("src/ui/refs.ts", [
    '/// <reference path="./ambient.d.ts" />',
    '/// <reference types="./ambient" />',
    '/// <reference types="react" />',
    'export type Name = LocalName;',
    'export const example = `/// <reference path="../bridge/cache.mjs" />`;',
  ].join("\n"));

  // Every type-only edge survives, including edges erased before bundling.
  return [
    "src/bridge/adapters/acp-session.mjs -types-> src/bridge/adapters/acp-profile.mjs",
    "src/bridge/bridge-rpc.mjs -types-> src/bridge/engine.mjs",
    "src/bridge/task-events.mjs -types-> src/projection.d.ts",
    "src/bridge/task-observer.mjs -types-> src/bridge/task-activity.mjs",
    "src/desktop/desktop-reads.mjs -types-> src/desktop/desktop-transport.mjs",
    "src/desktop/desktop-transport.mjs -types-> src/session-requests.d.ts",
    "src/desktop/renderer-api.d.ts -types-> src/projection.d.ts, src/desktop/ipc-contract.mjs",
    "src/desktop/window-controller.mjs -types-> src/desktop/ipc-host.mjs, src/desktop/window-profile.mjs",
    "src/session-requests.d.ts -types-> src/projection.d.ts",
    "src/ui/journal.ts -types-> src/bridge/event-envelope.mjs",
    "src/ui/refs.ts -types-> src/ui/ambient.d.ts",
    "src/ui/round.ts -types-> src/desktop/renderer-api.d.ts",
    "tests/fixtures/data.mjs -types-> tests/fixtures/hooks.mjs",
  ];
}

export function writeProjectViolations(write, compilerOptions) {
  const { staged, repositoryOnly } = stagedImports(write);
  const diagnostics = [
    ...staged, ...repositoryOnly,
    ...integrationViolations(write),
    ...suiteImports(write),
    ...desktopImports(write),
    ...serviceImports(write),
    ...adapterImports(write),
    ...rendererImports(write),
    ...dependencyCycles(write),
    ...uncheckedTypes(write),
    ...hostAccess(write),
    ...processAccess(write),
    ...browserAccess(write),
    ...toolInputs(write),
    ...compilerViolations(write, compilerOptions),
  ];
  return { staged, diagnostics };
}

function integrationViolations(write) {
  write("integration/b/install.mjs", [
    'import("../a/install.mjs");',
    'import "#bridge/engine.mjs";',
    'import "../../src/desktop/window.mjs";',
    'import "../../scripts/mesh.mjs";',
    '/** @typedef {import("../../src/ui/typed").Choice} Bad */',
    'export const probe = "diagnostic";',
  ].join("\n"));
  write("integration/shared.mjs", 'import "./a/install.mjs";');
  write("integration/b/smoke.mjs", 'import "#bridge/client.mjs"; import "node:child_process";');
  return [
    "Dependency cycle: integration/a/install.mjs -> integration/shared.mjs -> integration/a/install.mjs",
    "Integration import: integration/b/install.mjs -> src/bridge/engine.mjs",
    "Integration import: integration/b/install.mjs -> src/desktop/window.mjs",
    "Integration import: integration/b/install.mjs -> scripts/mesh.mjs",
    "Integration import: integration/b/install.mjs -> integration/a/install.mjs",
    "Integration import: integration/b/install.mjs -> src/ui/typed.ts",
    "Integration smoke missing shared handshake: integration/b/smoke.mjs",
    "Integration import: integration/b/smoke.mjs -> src/bridge/client.mjs",
    "Integration import: integration/b/smoke.mjs -> node:child_process",
    "Integration import: integration/shared.mjs -> integration/a/install.mjs",
  ];
}

function suiteImports(write) {
  write("src/bridge/startup.mjs", 'import "node:test";');
  write("scripts/statistics.mjs", 'export * from "node:test/reporters";');
  write("scripts/assemble.mjs", 'export const load = () => import("../tests/fixtures/data.mjs?copy");');
  write("scripts/verify-sample.mjs", 'import "../tests/hooks.test.mjs"; import "../tests/fixtures/data.mjs";');
  write("tests/fixtures/data.mjs", 'export * from "./nested/shared.mjs";');
  write("tests/fixtures/nested/shared.mjs", 'import "node:test/reporters"; import "../hooks.mjs";');
  write("native/status.mjs", '/** @typedef {import("../tests/good.types").Result} Result */\nexport {};');
  return [
    "Test dependency: native/status.mjs -> tests/good.types.ts",
    "Test dependency: scripts/assemble.mjs -> tests/fixtures/data.mjs",
    "Test dependency: scripts/statistics.mjs -> node:test/reporters",
    "Test dependency: scripts/verify-sample.mjs -> tests/hooks.test.mjs",
    "Test dependency: src/bridge/startup.mjs -> node:test",
    "Test dependency: tests/fixtures/hooks.mjs -> node:test",
    "Test dependency: tests/fixtures/nested/shared.mjs -> node:test/reporters",
    "Unmanaged script database: tests/fixtures/hooks.mjs -> node:sqlite",
    "Unmanaged screenshot output: tests/fixtures/hooks.mjs:3:40",
  ];
}

function desktopImports(write) {
  write("tests/orphan.test.mjs", 'import "../src/desktop/collaboration-session.mjs";');
  write("src/desktop/desktop-reads.mjs", 'import "./desktop-transport.mjs"; import "#bridge/client.mjs";');
  write("src/desktop/bypass.mjs", 'import "#bridge/line-framing.mjs";');
  write("src/desktop/window-controller.mjs", '/** @typedef {import("./collaboration-session.mjs").Session} Session */\nexport {};');
  write("src/bridge/daemon.mjs", "export {};");
  write("src/bridge/process.mjs", "export {};");
  write("src/desktop/worker.mjs", [
    'export * from "#bridge/daemon.mjs";',
    'export const create = () => import("#bridge/process.mjs");',
    'import "../../native/process-tree.mjs";',
  ].join("\n"));
  write("src/desktop/host.mjs", '/** @typedef {import("../ui/typed").Choice} Choice */\nexport const host = {};');
  return [
    "Line framing boundary: src/desktop/bypass.mjs -> src/bridge/line-framing.mjs",
    "Desktop transport ownership: src/desktop/desktop-reads.mjs -> src/desktop/desktop-transport.mjs",
    "Bridge client ownership: src/desktop/desktop-reads.mjs -> src/bridge/client.mjs",
    "Desktop type import: src/desktop/host.mjs -> src/ui/typed.ts",
    "Private desktop service: src/desktop/window-controller.mjs -> src/desktop/collaboration-session.mjs",
    "Private desktop service: tests/orphan.test.mjs -> src/desktop/collaboration-session.mjs",
    "Desktop host import: src/desktop/worker.mjs -> src/bridge/daemon.mjs",
    "Desktop host import: src/desktop/worker.mjs -> native/process-tree.mjs",
    "Desktop host import: src/desktop/worker.mjs -> src/bridge/process.mjs",
  ];
}

function serviceImports(write) {
  write("src/bridge/bridge-rpc.mjs", 'import "./engine.mjs"; import "./journal.mjs";');
  write("src/bridge/loopback.mjs", 'export const loopback = "127.0.0.1";');
  write("src/bridge/unrelated.mjs", 'import "./loopback.mjs";\n/** @typedef {import("./engine.mjs").Engine} Engine */\nexport const unrelated = 1;');
  write("src/bridge/engine.mjs", 'import "./task-output.mjs";');
  write("src/bridge/task-observer.mjs", 'import "./task-activity.mjs";');
  write("tests/catalog-bypass.mjs", 'import "../src/bridge/model-catalog-source.mjs";');
  write("scripts/source-bypass.mjs", 'import "../src/bridge/journal-source.mjs";');
  write("tests/index-bypass.mjs", 'import "../src/bridge/journal-index.mjs";');
  return [
    "Private journal source: scripts/source-bypass.mjs -> src/bridge/journal-source.mjs",
    "Private daemon service: src/bridge/bridge-rpc.mjs -> src/bridge/engine.mjs",
    "Private daemon service: src/bridge/bridge-rpc.mjs -> src/bridge/journal.mjs",
    "Private worker observation buffers: src/bridge/engine.mjs -> src/bridge/task-output.mjs",
    "Private engine runtime: src/bridge/task-observer.mjs -> src/bridge/task-activity.mjs",
    "Private daemon service: src/bridge/unrelated.mjs -> src/bridge/loopback.mjs",
    "Private daemon service: src/bridge/unrelated.mjs -> src/bridge/engine.mjs",
    "Private model catalog source: tests/catalog-bypass.mjs -> src/bridge/model-catalog-source.mjs",
    "Private journal index: tests/index-bypass.mjs -> src/bridge/journal-index.mjs",
  ];
}

function adapterImports(write) {
  write("src/bridge/adapters/index.mjs", 'import "./cursor.mjs";');
  write("src/desktop/persistence.mjs", 'import "#bridge/engine.mjs"; import "#bridge/adapters/index.mjs";');
  write("src/bridge/adapters/cursor.mjs", "export {};");
  write("src/bridge/adapters/dsh.mjs", "export {};");
  write("src/bridge/adapters/kimi.mjs", "export {};");
  write("src/bridge/wrong.mjs", 'import "./adapters/cursor.mjs"; import "./adapters/dsh.mjs"; import "./adapters/kimi.mjs";');
  write("src/bridge/adapters/codex-profile.mjs", "export {};");
  write("src/bridge/adapters/acp-session.mjs", 'import "./acp-profile.mjs";');
  write("src/bridge/adapters/acp-configuration.mjs", "export {};");
  write("src/bridge/leak.mjs", [
    'import "./adapters/codex-profile.mjs";',
    'import "./adapters/acp-session.mjs";',
    'import "./adapters/acp-configuration.mjs";',
  ].join(" "));
  return [
    "ACP adapter boundary: src/bridge/adapters/acp-session.mjs -> src/bridge/adapters/acp-profile.mjs",
    "Codex profile and model list boundary: src/bridge/leak.mjs -> src/bridge/adapters/codex-profile.mjs",
    "ACP session boundary: src/bridge/leak.mjs -> src/bridge/adapters/acp-session.mjs",
    "ACP configuration boundary: src/bridge/leak.mjs -> src/bridge/adapters/acp-configuration.mjs",
    "Worker adapter factory: src/bridge/wrong.mjs -> src/bridge/adapters/cursor.mjs",
    "DSH resume verification: src/bridge/wrong.mjs -> src/bridge/adapters/dsh.mjs",
    "Kimi mode negotiation: src/bridge/wrong.mjs -> src/bridge/adapters/kimi.mjs",
    "Private daemon service: src/desktop/persistence.mjs -> src/bridge/engine.mjs",
    "Worker construction: src/desktop/persistence.mjs -> src/bridge/adapters/index.mjs",
  ];
}

function rendererImports(write) {
  write("src/desktop/renderer-api.d.ts", 'export type { Choice } from "../ui/typed";');
  write("src/session-requests.d.ts", 'export type { Choice } from "./ui/typed";');
  write("src/bridge/task-events.mjs", '/** @typedef {import("../ui/typed").Choice} Choice */\nexport const task = 1;');
  write("src/bridge/cache.mjs", '/** @typedef {import("../desktop/renderer-api").Round} Round */\nexport const cache = {};');
  write("src/ui/log.ts", 'import { createEvent } from "../bridge/event-envelope.mjs"; createEvent();');
  write("src/ui/missing.ts", 'export type Broken = import("./absent").Type;');
  write("src/ui/ipc.ts", 'import "../desktop/ipc-contract.mjs";');
  write("src/ui/private.ts", 'export type Service = import("#bridge/engine.mjs").Engine;');
  write("src/ui/system.ts", 'import type { Stats } from "node:fs"; export type File = Stats;');
  write("src/ui/escape.ts", 'import { Runtime } from "../bridge/runtime.mjs"; export type Leak = Runtime;');
  write("src/ui/CompactView.tsx", 'import "./Deliveries";');
  write("src/ui/component.tsx", 'import "./model.ts";');
  write("src/bridge/private.d.ts", "declare type InternalRecord = string;");
  write("src/ui/across.ts", '/// <reference path="../bridge/private.d.ts" />\nexport type Copy = InternalRecord;');
  write("src/ui/implicit.ts", '/// <reference path="../bridge/private" />');
  write("src/ui/package.ts", '/// <reference types="../bridge/private" />');
  write("src/ui/external.ts", '/// <reference types="node" />');
  write("src/bridge/hidden.mjs", '/// <reference path="../ui/ambient.d.ts" />\nexport const value = 1;');
  write("src/ui/unknown.d.ts", '/// <reference path="orphan.d.ts" />');
  return [
    "Untracked type input: src/ui/missing.ts -> ./absent",
    "Untracked type input: src/ui/unknown.d.ts -> orphan.d.ts",
    "Bridge type import: src/bridge/cache.mjs -> src/desktop/renderer-api.d.ts",
    "Bridge type import: src/bridge/hidden.mjs -> src/ui/ambient.d.ts",
    "Domain import: src/bridge/task-events.mjs -> src/ui/typed.ts",
    "Desktop API import: src/desktop/renderer-api.d.ts -> src/ui/typed.ts",
    "Domain import: src/session-requests.d.ts -> src/ui/typed.ts",
    "Renderer import: src/ui/across.ts -> src/bridge/private.d.ts",
    "Private note section: src/ui/CompactView.tsx -> src/ui/Deliveries.tsx",
    "Private note projection: src/ui/component.tsx -> src/ui/model.ts",
    "Renderer import: src/ui/escape.ts -> src/bridge/runtime.mjs",
    "Renderer import: src/ui/external.ts -> node",
    "Renderer import: src/ui/implicit.ts -> src/bridge/private.d.ts",
    "Renderer import: src/ui/ipc.ts -> src/desktop/ipc-contract.mjs",
    "Renderer import: src/ui/log.ts -> src/bridge/event-envelope.mjs",
    "Renderer import: src/ui/package.ts -> src/bridge/private.d.ts",
    "Renderer import: src/ui/private.ts -> src/bridge/engine.mjs",
    "Private daemon service: src/ui/private.ts -> src/bridge/engine.mjs",
    "Renderer import: src/ui/system.ts -> node:fs",
  ];
}

function dependencyCycles(write) {
  write("src/ui/a.ts", 'export type { B } from "./b";');
  write("src/ui/b.d.ts", 'import type { C } from "./a"; export type B = C;');
  write("src/bridge/entry.d.ts", 'export type Link = typeof import("./link-a.mjs");');
  write("src/bridge/link-a.mjs", 'export * from "./link-b.mjs";');
  write("src/bridge/link-b.mjs", 'void import("./link-a.mjs");');
  write("src/ui/one.d.ts", '/// <reference path="two.d.ts" />');
  write("src/ui/two.d.ts", '/// <reference path="one.d.ts" />');
  // A type-only path can visit gamma first and hide the runtime back edge.
  write("src/ui/alpha.ts", 'import "./beta"; import "./gamma"; export class Start {}');
  write("src/ui/beta.ts", 'export type Ref = import("./gamma").Gamma;');
  write("src/ui/gamma.ts", 'import "./alpha"; export class Gamma {}');
  write("src/ui/shared-a.ts", 'import "./shared-b"; export type Link = import("./shared-c").C;');
  write("src/ui/shared-b.ts", 'import "./shared-c";');
  write("src/ui/shared-c.ts", 'import "./shared-a"; export class C {}');
  return [
    "Dependency cycle: src/ui/shared-a.ts -> src/ui/shared-b.ts -> src/ui/shared-c.ts -> src/ui/shared-a.ts",
    "Dependency cycle: src/ui/alpha.ts -> src/ui/gamma.ts -> src/ui/alpha.ts",
    "Dependency cycle: src/bridge/link-a.mjs -> src/bridge/link-b.mjs -> src/bridge/link-a.mjs",
    "Type dependency cycle: src/ui/shared-a.ts -> src/ui/shared-c.ts -> src/ui/shared-a.ts",
    "Type dependency cycle: src/ui/one.d.ts -> src/ui/two.d.ts -> src/ui/one.d.ts",
    "Type dependency cycle: src/ui/alpha.ts -> src/ui/beta.ts -> src/ui/gamma.ts -> src/ui/alpha.ts",
    "Type dependency cycle: src/ui/a.ts -> src/ui/b.d.ts -> src/ui/a.ts",
  ];
}

function uncheckedTypes(write) {
  write("src/ui/view.tsx", "export const child = <div>{null as any}</div>;");
  write("src/bridge/budget.mjs", "/** @param {Array<any>} rows */\nexport function invalid(rows) { return rows; }");
  write("src/desktop/api.d.ts", "export type Row = Promise<Array<any>>;");
  write("tests/fixtures/sample/isolated.tsx", "export const name = 1;");
  write("tests/fixtures/preview.tsx", "export function show(value: any) { return value; }");
  write("tests/directives.mjs", "/*\n @ts-ignore */\nexport const fail = bad;");
  write("src/ui/ignored.ts", "// @ts-ignore reason\nexport const name: string = 1;");
  write("src/desktop/hidden.d.ts", "// @TS-NOCHECK\nexport type Broken = Unknown;");
  write("src/ui/unchecked.mjs", "// @ts-check\n// @ts-ignore\nexport const missing = unknown;");
  write("tests/fixtures/unchecked.tsx", "/* @ts-expect-error */\nexport const broken = <Missing />;");
  write("tests/bad.types.ts", "// @ts-ignore\nexport const broken: string = 1;");
  write("tests/missed.types.tsx", "// @ts-expect-error Not checked by either compiler.\nexport const value: string = true;");
  write("tests/node/missed.ts", "// @ts-expect-error Only contract tests may assert errors.\nexport const value: string = true;");
  return [
    "Explicit any: src/bridge/budget.mjs:1:19",
    "Explicit any: src/desktop/api.d.ts:1:33",
    "Suppressed type check (@ts-nocheck): src/desktop/hidden.d.ts:1:1",
    "Suppressed type check (@ts-ignore): src/ui/ignored.ts:1:1",
    "Renderer source must be TypeScript: src/ui/unchecked.mjs",
    "Suppressed type check (@ts-ignore): src/ui/unchecked.mjs:2:1",
    "Explicit any: src/ui/view.tsx:1:36",
    "Suppressed type check (@ts-ignore): tests/bad.types.ts:1:1",
    "Suppressed type check (@ts-ignore): tests/directives.mjs:2:1",
    "Suppressed type check (@ts-expect-error): tests/missed.types.tsx:1:1",
    "Explicit any: tests/fixtures/preview.tsx:1:29",
    "Suppressed type check (@ts-expect-error): tests/fixtures/unchecked.tsx:1:1",
    "Suppressed type check (@ts-expect-error): tests/node/missed.ts:1:1",
  ];
}

function hostAccess(write) {
  write("scripts/other-lock.mjs", 'import { DatabaseSync as OtherLock } from "node:sqlite"; new OtherLock(file);');
  write("src/bridge/local-db.mjs", 'import "node:sqlite";');
  write("src/desktop/local-db.mjs", 'export { DatabaseSync } from "node:sqlite";');
  write("integration/b/local-db.mjs", 'await import("node:sqlite");');
  write("native/local-db.mjs", '/** @typedef {import("node:sqlite").DatabaseSync} Database */\nexport {};');
  write("scripts/copier.mjs", [
    'import { cpSync as clone } from "node:fs";',
    'import { promises as disk } from "node:fs";',
    'import * as files from "fs";',
    'import storage from "node:fs/promises";',
    'const { ["copyFileSync"]: send } = files;',
    'await disk.copyFile(src, dst);',
    'await files.promises.cp(src, dst);',
    'const copier = storage.cp.bind(storage);',
    'const { promises: asyncFiles } = files;',
    'asyncFiles.copyFile(src, dst);',
    'const fsModule = await import("node:fs");',
    'fsModule.copyFileSync(src, dst);',
    'export { cpSync as cloneTree } from "node:fs";',
  ].join("\n"));
  write("scripts/package.mjs", 'import { writeFileSync as publish } from "node:fs"; publish(path, data);');
  write("scripts/verification-run.mjs", 'import { mkdtempSync } from "node:fs"; mkdtempSync("run-");');
  write("scripts/raw-alias.mjs", 'const create = fs.mkdtempSync; create("x");');
  write("scripts/raw-pattern.mjs", 'const { ["mkdtemp"]: make } = fs; make("x");');
  write("scripts/unmanaged.mjs", 'import { mkdtempDisposableSync as open } from "node:fs"; open("unmanaged-");');
  write("src/bridge/unmanaged.mjs", 'import fs from "node:fs"; fs["mkdtempSync"]("unmanaged-");');
  write("tests/raw.mjs", 'import { mkdtempSync as temp } from "node:fs"; temp("unmanaged-");');
  write("tests/namespace.mjs", 'import * as fs from "node:fs/promises"; await fs.mkdtemp("unmanaged-");');
  return [
    "Unmanaged directory: src/bridge/unmanaged.mjs:1:27",
    ...["1:1", "5:7", "6:7", "7:7", "8:16", "10:1", "12:1", "13:1"]
      .map(at => "Unmanaged artifact copy: scripts/copier.mjs:" + at),
    "Unmanaged artifact write: scripts/package.mjs:1:1",
    "Unmanaged directory: scripts/raw-alias.mjs:1:7",
    "Unmanaged directory: scripts/raw-pattern.mjs:1:7",
    "Unmanaged directory: scripts/unmanaged.mjs:1:1",
    "Unmanaged directory: scripts/verification-run.mjs:1:1",
    "Unmanaged directory: scripts/verification-run.mjs:1:40",
    "Unmanaged directory: tests/namespace.mjs:1:47",
    "Unmanaged directory: tests/raw.mjs:1:1",
    "Unmanaged script database: integration/b/local-db.mjs -> node:sqlite",
    "Unmanaged script database: native/local-db.mjs -> node:sqlite",
    "Unmanaged script database: scripts/other-lock.mjs -> node:sqlite",
    "Unmanaged script database: src/bridge/local-db.mjs -> node:sqlite",
    "Unmanaged script database: src/desktop/local-db.mjs -> node:sqlite",
  ];
}

function processAccess(write) {
  write("scripts/defaults.mjs", [
    'import * as host from "node:process";',
    'host.default.kill(pid, 0);',
    'const { default: files } = await import("node:fs");',
    'files.promises.copyFile(a, b);',
    'const root = global; root.process.kill(pid, 0);',
    'delete root.process.env.X;',
    'root.Object.assign(root, data);',
  ].join("\n"));
  write("scripts/pid-alias.mjs", 'const { kill: send } = process; send(7, 0);');
  write("scripts/pid-import.mjs", 'import { kill as checkPid } from "node:process"; checkPid(1, 0);');
  write("scripts/pid-namespace.mjs", 'import * as host from "node:process"; const end = host.kill;');
  write("scripts/pid-wrapped.mjs", 'const stop = (process.kill); stop(7, 0);');
  write("scripts/pid-template.mjs", 'process[`kill`](123, 0);');
  write("scripts/pid.mjs", 'process.kill(Number(process.argv[2]), "SIGKILL");');
  write("src/bridge/probe.mjs", 'process["kill"](1, 0);');
  write("tests/legacy-probe.mjs", 'process.kill(pid, 0);');
  write("tests/legacy-cleanup.test.mjs", 'const { kill: terminate } = process; terminate(pid);');
  write("tests/allowed.test.mjs", 't.mock.method(process, "kill", fake); child.kill();');
  write("src/desktop/environment.mjs", 'process.env.AGENTSBRIDGE_NODE = node;');
  write("src/bridge/environment.mjs", 'import { env } from "node:process"; delete env.DEBUG;');
  write("tests/fixtures/global-env.mjs", 'const env = process.env; delete env.KEY;');
  write("tests/stalled.test.mjs", [
    'import { setTimeout as pause, setImmediate as settle } from "node:timers/promises";',
    'import timers from "timers/promises";',
    'Promise.race([data, pause(1000)]);',
    'Promise["race"]([data, timers.setTimeout(2000).then(fail)]);',
    'const wait = pause; Promise.race([wait(1), status]);',
    'Promise.race([data, settle()]);',
    'function local(pause) { return Promise.race([data, pause(10)]); }',
    'function custom(Promise) { return Promise.race([data, pause(10)]); }',
  ].join("\n"));
  write("scripts/stalled.mjs", [
    'import { promises } from "node:timers";',
    'Promise.race([run, promises["setTimeout"](500)]);',
  ].join("\n"));
  write("tests/unsafe-mocks.test.mjs", [
    'import { syncBuiltinESMExports as publish } from "node:module";',
    'import * as nodeModule from "module";',
    'nodeModule["syncBuiltinESMExports"]();',
    'const unrelated = { syncBuiltinESMExports() {} };',
    'unrelated.syncBuiltinESMExports();',
  ].join("\n"));
  write("tests/unsafe.test.mjs", [
    'process.env.AGENTSBRIDGE_NO_UI = "1";',
    'process.env = { ...process.env };',
    'Object.assign(process.env, overrides);',
  ].join("\n"));
  write("scripts/environment.mjs", [
    'process.env.MODE = "unsafe";',
    'delete process["env"][key];',
    'process.env = { ...process.env };',
    'Object.assign(process.env, overrides);',
    'process.env[key] ??= value;',
    'Reflect.set(process.env, key, value);',
    'Object.defineProperty(process.env, key, { value });',
  ].join("\n"));
  write("scripts/process-state.mjs", [
    'import { env as settings } from "node:process";',
    'import * as host from "process";',
    'const { env: variables } = host; const system = host;',
    'settings.MODE = "unsafe";',
    'delete host.env[name];',
    'Reflect.set(variables, name, value);',
    'Object.assign(system["env"], overrides);',
    'const current = process.env; current[key] ??= value;',
    'system.kill(pid, 0);',
    'const root = globalThis; root.hook = fn;',
    'function outer() { const { env: inner } = process; return () => delete inner[this.key]; }',
    'function attach() { const root = globalThis; Object.assign(root, hook); }',
    'import { chromium as browser } from "playwright"; browser.launch();',
  ].join("\n"));
  write("scripts/global.mjs", [
    'globalThis.fixture = state;',
    'delete globalThis[key];',
    'Object.assign(globalThis, state);',
    'Object.defineProperties(globalThis, fields);',
    'Reflect.defineProperty(globalThis, "hook", { value });',
    'Reflect.deleteProperty(globalThis, "hook");',
    '(globalThis).counter++;',
  ].join("\n"));
  return [
    "Unmanaged process signal: src/bridge/probe.mjs:1:1",
    "Unmanaged process signal: tests/legacy-probe.mjs:1:1",
    "Unmanaged process signal: tests/legacy-cleanup.test.mjs:1:7",
    "Runtime environment mutation: src/desktop/environment.mjs:1:1",
    "Runtime environment mutation: src/bridge/environment.mjs:1:37",
    "Unscoped verification environment: tests/fixtures/global-env.mjs:1:26",
    ...["3:1", "4:1", "5:21"].map(at => "Unmanaged timeout race: tests/stalled.test.mjs:" + at),
    "Unmanaged timeout race: scripts/stalled.mjs:2:1",
    "Unscoped builtin mock: tests/unsafe-mocks.test.mjs:1:1",
    "Unscoped builtin mock: tests/unsafe-mocks.test.mjs:3:1",
    ...["1:1", "2:1", "3:1"]
      .map(at => "Unscoped verification environment: tests/unsafe.test.mjs:" + at),
    ...["1:1", "2:1", "3:1", "4:1", "5:1", "6:1", "7:1"]
      .map(at => "Unscoped verification environment: scripts/environment.mjs:" + at),
    ...["1:1", "2:1", "3:1", "4:1", "5:1", "6:1", "7:1"]
      .map(at => "Unscoped script global: scripts/global.mjs:" + at),
    "Unmanaged process signal: scripts/defaults.mjs:2:1",
    "Unmanaged artifact copy: scripts/defaults.mjs:4:1",
    "Unmanaged process signal: scripts/defaults.mjs:5:22",
    "Unscoped verification environment: scripts/defaults.mjs:6:1",
    "Unscoped script global: scripts/defaults.mjs:7:1",
    "Unmanaged process signal: scripts/pid-alias.mjs:1:7",
    "Unmanaged process signal: scripts/pid-import.mjs:1:1",
    "Unmanaged process signal: scripts/pid-namespace.mjs:1:45",
    "Unmanaged process signal: scripts/pid-template.mjs:1:1",
    "Unmanaged process signal: scripts/pid-wrapped.mjs:1:7",
    "Unmanaged process signal: scripts/pid.mjs:1:1",
    ...["4:1", "5:1", "6:1", "7:1", "8:30", "11:65"]
      .map(at => "Unscoped verification environment: scripts/process-state.mjs:" + at),
    "Unmanaged process signal: scripts/process-state.mjs:9:1",
    "Unscoped script global: scripts/process-state.mjs:10:26",
    "Unscoped script global: scripts/process-state.mjs:12:46",
    "Unmanaged Chromium launch: scripts/process-state.mjs:13:51",
    "Undeclared package: scripts/process-state.mjs -> playwright",
  ];
}

function browserAccess(write) {
  write("scripts/predicate.mjs", [
    "page.waitForFunction(async () => await read());",
    "page.waitForFunction((async () => await read()));",
    "page.waitForFunction((async function () { return read(); }));",
  ].join("\n"));
  write("scripts/shot.mjs", [
    "page.screenshot({path});",
    "panel['screenshot']({ 'path': destination });",
    "page.screenshot({ ['path']: path });",
    "page.screenshot({ ...options });",
    "page.screenshot(options);",
    "page.screenshot();",
    "const capture = panel.screenshot.bind(panel);",
    "const { screenshot: read } = window;",
  ].join("\n"));
  write("scripts/inspect.mjs", 'chromium["launch"](); playwright.chromium.launch();');
  write("src/ui/global.ts", [
    'window.bridge.window("close");',
    'const api = globalThis.window["bridge"];',
    'const { bridge: desktop } = window;',
    'function select() { return window?.bridge.request; }',
    'const { ["bridge"]: direct } = self;',
    'read((window)[`bridge`]);',
    'window[("bridge")];',
    'const { ["bridge" as const]: checked } = self;',
    'const apiWindow = window satisfies Window; apiWindow.bridge;',
    '(window as Window)!.bridge;',
    '(<Window>window).bridge;',
  ].join("\n"));
  write("scripts/unbound-window.mjs", [
    "BrowserWindow.getAllWindows()[0].close();",
    "BrowserWindow['getAllWindows']().at(0);",
    "const [w] = BrowserWindow.getAllWindows();",
    "const { getAllWindows: all } = BrowserWindow;",
    "const read = BrowserWindow.getAllWindows.bind(BrowserWindow);",
    "app.browserWindow(page);",
    "const { browserWindow: select } = app;",
    "BrowserWindow.getAllWindows().map(w => w.close());",
    "BrowserWindow['getAllWindows']().map(w => w)[0].destroy();",
    "BrowserWindow.getAllWindows().map(w => w.getBounds());",
  ].join("\n"));
  write("scripts/desktop-qa-interaction.mjs", "BrowserWindow.getAllWindows()[0].show();");
  write("scripts/browser-alias.mjs", 'const { launch: start } = playwright.chromium; start();');
  write("scripts/browser-bind.mjs", 'const open = chromium.launch.bind(chromium);');
  return [
    ...["1:1", "2:13", "3:7", "4:28", "5:7", "6:6", "7:1", "8:7", "9:44", "10:1", "11:1"]
      .map(at => "Global renderer bridge: src/ui/global.ts:" + at),
    "Unmanaged Chromium launch: scripts/browser-alias.mjs:1:7",
    "Unmanaged Chromium launch: scripts/browser-bind.mjs:1:14",
    "Unverified desktop window: scripts/desktop-qa-interaction.mjs:1:1",
    "Unmanaged Chromium launch: scripts/inspect.mjs:1:1",
    "Unmanaged Chromium launch: scripts/inspect.mjs:1:23",
    ...["1:1", "2:1", "3:1"]
      .map(at => "Async waitForFunction predicate: scripts/predicate.mjs:" + at),
    ...["1:1", "2:1", "3:1", "4:1", "5:1", "6:1", "7:17", "8:7"]
      .map(at => "Unmanaged screenshot output: scripts/shot.mjs:" + at),
    ...["1:1", "2:1", "3:13", "4:7", "5:14", "6:1", "7:7", "8:1", "9:1", "10:1"]
      .map(at => "Unverified desktop window: scripts/unbound-window.mjs:" + at),
  ];
}

function toolInputs(write) {
  write("scripts/extra.mjs", 'import "undeclared/subpath"; await import("@vendor/missing/sub");');
  write("scripts/verify-avatar-app.mjs", 'import "../src/bridge/runtime.mjs"; await import("electron");');
  write("scripts/desktop-qa-replay.mjs", 'import "../src/bridge/runtime.mjs";');
  return [
    "Desktop QA missing target resolution: scripts/desktop-qa-replay.mjs",
    "Desktop QA must load bridge modules from its target: scripts/desktop-qa-replay.mjs -> src/bridge/runtime.mjs",
    "Desktop QA missing target resolution: scripts/verify-avatar-app.mjs",
    "Desktop QA must load bridge modules from its target: scripts/verify-avatar-app.mjs -> src/bridge/runtime.mjs",
    "Desktop QA must use the selected executable: scripts/verify-avatar-app.mjs",
    "Undeclared package: scripts/extra.mjs -> undeclared",
    "Undeclared package: scripts/extra.mjs -> @vendor/missing",
  ];
}

function stagedImports(write) {
  write("src/bridge/runtime.mjs", 'import "../desktop/window.mjs";');
  write("src/desktop/main.mjs", [
    'import "../ui/helpers.mjs";',
    'import "./window-drag.mjs";',
    'import "./window-geometry.mjs";',
    'import "./window-presentation.mjs";',
    'import "./desktop-reads.mjs";',
    'import "./desktop-replies.mjs";',
    'import "./live-subscription.mjs";',
    'import "./history-directory.mjs";',
    'import "./native-drag-monitor.mjs";',
    'import "./preload.mjs";',
    'import "./renderer-api.d.ts";',
  ].join(" "));
  write("src/ui/helpers.mjs", "export {};");
  write("scripts/mesh.mjs", 'import "./dev-only.mjs";');
  write("scripts/dev-only.mjs", "export {};");
  write("scripts/scoped-send.mjs", 'import "react";');
  write("src/desktop/preload.mjs", [
    'import "../../scripts/scoped-send.mjs";',
    'import "node:fs";',
    'import "./window.mjs";',
    'import "#bridge/runtime.mjs";',
  ].join("\n"));
  write("src/desktop/ipc-contract.mjs", 'import "./window.mjs";');
  write("src/bridge/mcp.mjs", "export {};");
  write("src/bridge/entry.mjs", 'import "./mcp.mjs";');
  write("src/bridge/helper.mjs", "export {};");
  write("native/process-tree.mjs", 'import "../src/bridge/helper.mjs";');
  write("src/bridge/consumer.mjs", [
    'import "./workspace.mjs";',
    'import "./task-activity.mjs";',
    'import "./task-waiters.mjs";',
    'import "./collaboration-start.mjs";',
    'import "./collaboration-cache.mjs";',
    'import "./terminal-state.mjs";',
    'import "../../scripts/mesh.mjs";',
  ].join(" "));
  const staged = [
    "Staged runtime import: native/process-tree.mjs -> ../src/bridge/helper.mjs",
    "Staged runtime import: scripts/mesh.mjs -> ./dev-only.mjs",
    "Staged runtime import: scripts/scoped-send.mjs -> react",
    "Staged runtime import: src/bridge/consumer.mjs -> ../../scripts/mesh.mjs",
    "Staged runtime import: src/bridge/entry.mjs -> ./mcp.mjs",
    "Staged runtime import: src/bridge/runtime.mjs -> ../desktop/window.mjs",
    "Staged runtime import: src/desktop/ipc-contract.mjs -> ./window.mjs",
    "Staged runtime import: src/desktop/main.mjs -> ../ui/helpers.mjs",
    "Staged runtime import: src/desktop/main.mjs -> ./preload.mjs",
    "Staged runtime import: src/desktop/main.mjs -> ./renderer-api.d.ts",
    "Staged runtime import: src/desktop/preload.mjs -> ../../scripts/scoped-send.mjs",
    "Sandboxed desktop preload cannot load node:fs (Staged runtime import: src/desktop/preload.mjs -> node:fs)",
    "Staged runtime import: src/desktop/preload.mjs -> ./window.mjs",
    "Staged runtime import: src/desktop/preload.mjs -> #bridge/runtime.mjs",
  ];
  const repositoryOnly = [
    "Renderer source must be TypeScript: src/ui/helpers.mjs",
    "Unrecorded build input: scripts/mesh.mjs -> scripts/dev-only.mjs",
    "Private workspace access: src/bridge/consumer.mjs -> src/bridge/workspace.mjs",
    "Private engine runtime: src/bridge/consumer.mjs -> src/bridge/task-activity.mjs",
    "Private engine runtime: src/bridge/consumer.mjs -> src/bridge/task-waiters.mjs",
    "Private engine runtime: src/bridge/consumer.mjs -> src/bridge/collaboration-start.mjs",
    "Private engine runtime: src/bridge/consumer.mjs -> src/bridge/collaboration-cache.mjs",
    "Private engine runtime: src/bridge/consumer.mjs -> src/bridge/terminal-state.mjs",
    "Private window controller service: src/desktop/main.mjs -> src/desktop/window-drag.mjs",
    "Private window controller service: src/desktop/main.mjs -> src/desktop/window-geometry.mjs",
    "Private window controller service: src/desktop/main.mjs -> src/desktop/window-presentation.mjs",
    "Private desktop session service: src/desktop/main.mjs -> src/desktop/desktop-reads.mjs",
    "Desktop reply ownership: src/desktop/main.mjs -> src/desktop/desktop-replies.mjs",
    "Private desktop session service: src/desktop/main.mjs -> src/desktop/live-subscription.mjs",
    "Private desktop session service: src/desktop/main.mjs -> src/desktop/history-directory.mjs",
    "Native drag monitor boundary: src/desktop/main.mjs -> src/desktop/native-drag-monitor.mjs",
    "Desktop host import: src/desktop/preload.mjs -> src/bridge/runtime.mjs",
  ];
  return { staged, repositoryOnly };
}

function compilerViolations(write, compilerOptions) {
  write("tsconfig.json", JSON.stringify({
    compilerOptions: {
      ...compilerOptions, strictNullChecks: false, noUnusedLocals: false, noImplicitReturns: false,
      noFallthroughCasesInSwitch: false, forceConsistentCasingInFileNames: false,
    },
    exclude: ["src/ui/typed.ts", "tests/good.types.ts", "src/projection.d.ts", "tests/fixtures/**/*.tsx"],
  }));
  write("tsconfig.node.json", JSON.stringify({
    extends: "./tsconfig.json",
    compilerOptions: {
      checkJs: false, noCheck: true, noImplicitAny: false, skipLibCheck: true,
      noUnusedParameters: false, erasableSyntaxOnly: false,
    },
    exclude: [
      "src/bridge/runtime.mjs", "scripts/mesh.mjs", "tests/node/host.types.ts", "integration/b/plan.mjs",
      "src/desktop/main.mjs", "src/desktop/window.mjs", "src/desktop/preload.mjs",
      "src/desktop/renderer-api.d.ts", "src/projection.d.ts",
    ],
  }));
  const inherited = [
    "noUnusedLocals", "noImplicitReturns", "noFallthroughCasesInSwitch",
    "forceConsistentCasingInFileNames", "strictNullChecks",
  ];
  const host = [
    ...inherited, "checkJs", "erasableSyntaxOnly", "noUnusedParameters",
    "noImplicitAny", "noCheck", "skipLibCheck",
  ];
  return [
    ...inherited.map(key => "Disabled compiler check: tsconfig.json " + key),
    ...host.map(key => "Disabled compiler check: tsconfig.node.json " + key),
    ...[
      "src/projection.d.ts", "src/ui/typed.ts", "tests/good.types.ts", "tests/fixtures/preview.tsx",
      "tests/fixtures/unchecked.tsx", "tests/fixtures/sample/isolated.tsx",
    ].map(file => "Type check missing from tsconfig.json: " + file),
    ...[
      "src/projection.d.ts", "scripts/mesh.mjs", "src/bridge/runtime.mjs", "integration/b/plan.mjs",
      "src/desktop/window.mjs", "src/desktop/preload.mjs", "src/desktop/renderer-api.d.ts",
      "src/desktop/main.mjs", "tests/node/host.types.ts",
    ].map(file => "Type check missing from tsconfig.node.json: " + file),
  ];
}
