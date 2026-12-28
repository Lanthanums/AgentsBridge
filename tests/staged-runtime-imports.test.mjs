import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeProjectViolations, writeValidProject } from "./fixtures/architecture-project.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { childEnvironment } from "../src/bridge/launch-environment.mjs";
import { unusedPrivateImports } from "../scripts/check-architecture.mjs";
import { sourceModuleFiles } from "../scripts/source-files.mjs";
import { moduleInputs, preloadContents, verifyStagedRuntimeImports } from "../scripts/staged-runtime-imports.mjs";

const checker = fileURLToPath(new URL("../scripts/check-architecture.mjs", import.meta.url));

const compilerOptions = {
  moduleResolution: "Bundler", allowJs: true, checkJs: true, strict: true,
  noUncheckedIndexedAccess: true, noEmit: true, noUnusedLocals: true, noUnusedParameters: true,
  noImplicitReturns: true, noFallthroughCasesInSwitch: true, erasableSyntaxOnly: true,
};

test("private import permissions need a direct runtime or type edge of their own", () => {
  const module = "src/bridge/task-activity.mjs";
  const owner = "src/bridge/engine.mjs";
  const observer = "src/bridge/task-observer.mjs";
  const runtime = { path: module, kind: "import-statement", external: false };
  const type = { ...runtime, kind: "type" };
  const graph = {
    [module]: { imports: [] },
    [owner]: { imports: [runtime] },
    [observer]: { imports: [type] },
  };
  const missing = () => unusedPrivateImports(graph).filter(problem => problem.endsWith(" -> " + module));
  assert.deepEqual(missing(), []);
  graph[owner].imports = [type];
  graph[observer].imports = [runtime];
  const both = [
    `Unused private runtime import: ${owner} -> ${module}`,
    `Unused private type import: ${observer} -> ${module}`,
  ];
  assert.deepEqual(missing(), both);
  graph[owner].imports = [{ ...runtime, external: true }];
  delete graph[observer];
  assert.deepEqual(missing(), both);
  graph[owner].imports = [runtime];
  delete graph[module];
  assert.deepEqual(missing(), both);
});

test("importing the architecture checker cannot inspect or report on the caller's project", () => {
  const cwd = fixtureDirectory("ab-architecture-import-");
  writeFileSync(join(cwd, "package.json"), "not a project");
  const source = "await import(" + JSON.stringify(pathToFileURL(checker).href) + ")";
  const imported = spawnSync(process.execPath, ["--input-type=module", "--eval", source, "--", checker, "--graph"], {
    cwd, encoding: "utf8", windowsHide: true, timeout: 10000,
  });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, "");
  assert.deepEqual(readdirSync(cwd), ["package.json"]);
});

test("script and integration imports cannot run tools, resolve Electron or change the caller", () => {
  const cwd = fixtureDirectory("ab-imports-");
  const project = dirname(dirname(checker));
  const urls = ["scripts", "integration"].flatMap(directory => sourceModuleFiles(join(project, directory)))
    .filter(file => file.endsWith(".mjs"))
    .map(file => pathToFileURL(file).href)
    .sort();
  assert.ok(urls.includes(pathToFileURL(checker).href));
  // Keep this safe if an entry guard disappears. Node denies writes and
  // subprocesses. Trap network calls even when a module catches a failure.
  const source = `
    import { registerHooks, syncBuiltinESMExports } from "node:module";
    import net from "node:net";
    import assert from "node:assert/strict";
    const attempted = [];
    let current;
    const reject = operation => () => {
      attempted.push([current, operation]);
      throw new Error("Unexpected " + operation);
    };
    registerHooks({ resolve(name, context, next) {
      if (name === "electron") reject("binary resolution")();
      return next(name, context);
    } });
    globalThis.fetch = reject("fetch");
    net.Socket.prototype.connect = reject("connect");
    net.Server.prototype.listen = reject("listen");
    syncBuiltinESMExports();
    const before = { ...process.env };
    for (const url of ${JSON.stringify(urls)}) {
      current = url;
      await import(url);
    }
    assert.deepEqual(attempted, []);
    const keys = new Set([...Object.keys(before), ...Object.keys(process.env)]);
    assert.deepEqual([...keys].filter(name => process.env[name] !== before[name]), []);
    console.log("imports complete");
  `;
  const result = spawnSync(process.execPath, [
    "--permission", "--allow-fs-read=" + project, "--input-type=module", "-", "--invalid-target",
  ], {
    cwd, input: source, encoding: "utf8", windowsHide: true, timeout: 15000,
    env: childEnvironment({
      TMP: cwd, TEMP: cwd, TMPDIR: cwd, AGENTSBRIDGE_HOME: cwd,
      AGENTSBRIDGE_URL: undefined, AGENTSBRIDGE_TOKEN: undefined,
    }),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "imports complete");
  assert.deepEqual(readdirSync(cwd), []);
});

test("the test command discovers root and nested suites without running helper modules", () => {
  const { root: cwd, write } = architectureFixture("ab-test-discovery-");
  const project = dirname(dirname(checker));
  const { scripts } = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
  // Let Node expand a quoted glob on every shell, including shells that
  // would otherwise expand ** as just one directory level.
  const pattern = /"([^"]+)"$/.exec(scripts.test)?.[1];
  assert.ok(pattern, "Pass a quoted test glob to Node");
  const suites = ["root.test.mjs", "feature/check.test.mjs", "node/sub/with spaces.test.mjs"];
  for (const file of [...suites, "fixtures/worker.mjs", "node/deep/cases.types.ts"])
    write("tests/" + file, "export {};");
  assert.deepEqual(globSync(pattern, { cwd }).sort(), suites.map(file => join("tests", file)).sort());
  const expected = sourceModuleFiles(join(project, "tests")).filter(file => file.endsWith(".test.mjs"));
  assert.deepEqual(globSync(pattern, { cwd: project }).map(file => join(project, file)).sort(), expected.sort());
});

test("nested type tests must be compiler roots even if they contain only positive checks", () => {
  const { write, check } = architectureFixture("ab-type-test-roots-");
  const ui = "tests/ui/extra/render.types.ts";
  const host = "tests/node/extra/bridge.types.ts";
  for (const file of [ui, host]) write(file, "export const broken: string = 1;");
  write("tsconfig.json", JSON.stringify({ compilerOptions, files: [host] }));
  write("tsconfig.node.json", JSON.stringify({ extends: "./tsconfig.json", files: [ui] }));
  const missing = check();
  assert.equal(missing.status, 1, missing.stdout);
  assert.ok(missing.stderr.includes("Type check missing from tsconfig.json: " + ui), missing.stderr);
  assert.ok(missing.stderr.includes("Type check missing from tsconfig.node.json: " + host), missing.stderr);
  for (const file of [ui, host])
    write(file, "// @ts-expect-error Only valid in a compiled contract test.\nexport const broken: string = 1;");
  write("tsconfig.json", JSON.stringify({ compilerOptions, files: [ui] }));
  write("tsconfig.node.json", JSON.stringify({ extends: "./tsconfig.json", files: [host] }));
  const covered = check();
  assert.equal(covered.status, 0, covered.stderr);
});

test("verification scripts can use fixture helpers without importing test cases", () => {
  const { write, check } = architectureFixture("ab-test-dependencies-");
  write("tests/fixtures/helpers.mjs", [
    'export * from "./nested/run.test.mjs";',
    '/** @typedef {import("./sample.types").Entry} Fixture */',
  ].join("\n"));
  write("tests/fixtures/nested/run.test.mjs", "export {};");
  write("tests/fixtures/sample.types.ts", "export type Entry = string;");
  write("scripts/verify-sample.mjs", [
    'import "../tests/fixtures/helpers.mjs";',
    'import "../tests/fixtures/nested/run.test.mjs";',
    '/** @typedef {import("../tests/fixtures/sample.types").Entry} Fixture */',
  ].join("\n"));
  const result = check();
  assert.equal(result.status, 1, result.stdout);
  assert.ok(!result.stderr.includes(" -> tests/fixtures/helpers.mjs"), result.stderr);
  for (const owner of ["scripts/verify-sample.mjs", "tests/fixtures/helpers.mjs"]) {
    for (const file of ["nested/run.test.mjs", "sample.types.ts"])
      assert.ok(result.stderr.includes("Test dependency: " + owner + " -> tests/fixtures/" + file), result.stderr);
  }
});

function architectureFixture(prefix) {
  const root = fixtureDirectory(prefix);
  for (const directory of ["src", "native", "scripts", "integration", "tests"])
    mkdirSync(join(root, directory));
  function write(path, content) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  function check(...args) {
    const result = spawnSync(process.execPath, [checker, ...(args.length ? args : ["--graph"])], {
      cwd: root, encoding: "utf8", windowsHide: true, timeout: 10000,
    });
    assert.ifError(result.error);
    return result;
  }
  write("package.json", '{"type":"module"}');
  write("tsconfig.json", JSON.stringify({ compilerOptions }));
  write("tsconfig.node.json", JSON.stringify({ extends: "./tsconfig.json" }));
  return { root, write, check };
}

test("the dependency graph follows each consuming compiler, including shared type-only imports", () => {
  const { write, check } = architectureFixture("ab-compiler-graph-");
  const shared = "src/projection.d.ts";
  const view = "src/ui/view.ts";
  const host = "src/bridge/owner.mjs";
  write("tsconfig.json", JSON.stringify({
    compilerOptions: { ...compilerOptions, paths: { scope: ["./src/ui/view"] } },
    files: [shared, view],
  }));
  write("tsconfig.node.json", JSON.stringify({
    extends: "./tsconfig.json",
    compilerOptions: { paths: { scope: ["./src/bridge/owner.mjs"], leak: ["./src/ui/view"] } },
    files: [
      shared, host, "src/desktop/alias.mjs", "src/desktop/plain.mjs",
      "tests/node/erased.types.ts", "tests/node/retained.types.ts",
    ],
  }));
  write(shared, 'export type Scope = typeof import("scope");');
  write(view, "export type Choice = string;");
  write(host, "export const owner = 1;");
  write("src/desktop/alias.mjs", [
    '/** @typedef {import("leak").Choice} Choice */',
    "/** @typedef {any} Unsafe */",
    '/** @typedef {import("leak").Choice} SameChoice */',
    '/** @typedef {import("scope").owner} Host */',
    "/** @type {number} */",
    "export const last = 0;",
  ].join("\n"));
  write("src/desktop/plain.mjs", 'import "leak";');
  write("tests/node/erased.types.ts", 'import { Choice } from "leak"; export type Copy = Choice;');
  write("tests/node/retained.types.ts", 'import { owner } from "scope"; export const copy = owner;');
  const result = check();
  assert.equal(result.status, 1, result.stderr);
  for (const problem of [
    "Domain import: " + shared + " -> " + view,
    "Domain import: " + shared + " -> " + host,
    "Explicit any: src/desktop/alias.mjs:2:",
    "Desktop type import: src/desktop/alias.mjs -> " + view,
    "Desktop type import: src/desktop/plain.mjs -> " + view,
  ]) assert.ok(result.stderr.includes(problem), result.stderr);
  // Repeated JSDoc references share one edge. A syntax violation between
  // them cannot hide later imports in the same comment group.
  assert.ok(result.stdout.split(/\r?\n/).includes(`src/desktop/alias.mjs -types-> ${view}, ${host}`), result.stdout);
  assert.ok(result.stdout.includes("tests/node/erased.types.ts -types-> " + view), result.stdout);
  assert.ok(!result.stderr.includes("Undeclared package: tests/node/erased.types.ts"), result.stderr);
  assert.ok(result.stderr.includes("Undeclared package: tests/node/retained.types.ts -> scope"), result.stderr);
});

test("integration imports remain traceable except for the DSH package loader", async () => {
  const { root, write } = architectureFixture("ab-integration-imports-");
  const installer = "integration/dsh/install.mjs";
  const other = "integration/codex/install.mjs";
  const loader = 'import { createRequire as select } from "node:module"; export const load = select(import.meta.url);';
  write(installer, loader);
  write(other, 'export const load = () => import("../shared.mjs");');
  write("integration/shared.mjs", "export {};");
  const inputs = await moduleInputs(root, ["integration"]);
  assert.equal(inputs[other].imports[0].path, "integration/shared.mjs");
  for (const [file, source, reason] of [
    [other, loader, "Indirect"],
    [other, 'export const load = name => import(name);', "Computed"],
    [installer, 'export const load = name => import(name);', "Computed"],
    [installer, 'export const load = process.getBuiltinModule;', "Indirect"],
    ["integration/shared.mjs", 'export const load = id => require.resolve(id);', "Indirect"],
  ]) {
    write(file, source);
    await assert.rejects(moduleInputs(root, ["integration"]), (error) =>
      error.message.includes(reason + " runtime import: " + file + ":1:"));
    write(file, "export {};");
  }
});

test("selected desktop checks cannot load the local runtime through helper imports", () => {
  const { write, check } = architectureFixture("ab-target-imports-");
  write("package.json", JSON.stringify({
    type: "module", imports: { "#bridge/*": "./src/bridge/*" }, devDependencies: { electron: "1" },
  }));
  write("scripts/verify-ui-live.mjs", 'import "./desktop-qa-target.mjs"; import "./prepare.mjs";');
  write("scripts/desktop-qa-target.mjs", [
    '/** @typedef {typeof import("../src/bridge/daemon.mjs")} Daemon */',
    '/** @typedef {import("electron").BrowserWindow} Window */',
    'export const fallback = () => import("../src/bridge/event-envelope.mjs");',
    'export const load = path => import(path);',
  ].join("\n"));
  write("scripts/prepare.mjs", 'export * from "./shared.mjs"; import "./desktop-qa-close.mjs";');
  write("scripts/desktop-qa-close.mjs", 'export const read = () => process.getBuiltinModule("node:fs/promises");');
  write("scripts/shared.mjs", 'import "#bridge/client.mjs";');
  write("scripts/verify-reference-preview.mjs", 'await import("electron"); export const load = path => import(path);');
  const services = ["daemon", "engine", "journal", "ui-launcher", "process", "adapters/acp"];
  for (const name of [...services, "client", "event-envelope"]) write(`src/bridge/${name}.mjs`, "export {};");
  const valid = check();
  assert.equal(valid.status, 0, valid.stderr);
  write("scripts/shared.mjs", [
    'await import("electron");',
    ...services.map(name => `import "#bridge/${name}.mjs";`),
  ].join("\n"));
  const invalid = check();
  assert.equal(invalid.status, 1, invalid.stderr);
  const errors = invalid.stderr.trim().split(/\r?\n/);
  assert.deepEqual(errors.sort(), [
    "Desktop QA must use the selected executable: scripts/shared.mjs",
    ...services.map(name => `Desktop QA must load bridge modules from its target: scripts/shared.mjs -> src/bridge/${name}.mjs`),
  ].sort());
  write("scripts/shared.mjs", "export const load = name => import(name);");
  const hidden = check();
  assert.equal(hidden.status, 1);
  assert.match(hidden.stderr, /Computed runtime import: scripts\/shared\.mjs:1:/);
  write("scripts/shared.mjs", "export {};");
  write("scripts/desktop-qa-target.mjs", "export const load = process.getBuiltinModule;");
  const indirect = check();
  assert.equal(indirect.status, 1);
  assert.match(indirect.stderr, /Indirect runtime import: scripts\/desktop-qa-target\.mjs:1:/);
  write("scripts/desktop-qa-target.mjs", "export {};");
  write("scripts/desktop-qa-close.mjs", "export const read = name => process.getBuiltinModule(name);");
  const computed = check();
  assert.equal(computed.status, 1);
  assert.match(computed.stderr, /Indirect runtime import: scripts\/desktop-qa-close\.mjs:1:/);
});

test("the architecture and build checks inspect imports at staged runtime paths", async () => {
  const { root, write, check } = architectureFixture("ab-staged-imports-");
  const expectedTypes = writeValidProject(write);
  const valid = check();
  assert.equal(valid.status, 0, valid.stderr);
  const types = valid.stdout.split(/\r?\n/).filter(line => line.includes(" -types-> "));
  assert.deepEqual(types.sort(), expectedTypes.sort());
  await verifyStagedRuntimeImports(root);

  const { diagnostics, staged } = writeProjectViolations(write, compilerOptions);
  const invalid = check();
  assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
  assert.deepEqual(invalid.stderr.trimEnd().split(/\r?\n/).sort(), diagnostics.sort());
  await assert.rejects(verifyStagedRuntimeImports(root), (error) => {
    assert.deepEqual(error.message.split(/\r?\n/).sort(), staged.sort());
    return true;
  });
});

test("module variants have one source owner without losing their original runtime specifiers", async () => {
  const { root, write, check } = architectureFixture("ab-module-identity-");
  for (const path of ["scripts/mesh.mjs", "scripts/scoped-send.mjs", "native/process-tree.mjs",
    "integration/shared.mjs", "src/bridge/mcp.mjs"]) write(path, "export {};");
  write("src/bridge/value.mjs", "export const value = {};");
  write("src/bridge/service.mjs", 'export const load = () => import("./value.mjs?fresh");');
  write("tests/select.test.mjs", [
    'import "../src/bridge/value.mjs?one";',
    'import "../src/bridge/value.mjs#two";',
    'import "../src/bridge/value.mjs?three#four";',
  ].join("\n"));
  await verifyStagedRuntimeImports(root);
  const valid = check();
  assert.equal(valid.status, 0, valid.stderr);
  assert.doesNotMatch(valid.stdout, /value\.mjs[?#]/);
  assert.equal(valid.stdout.split("\n").find(row => row.startsWith("tests/select.test.mjs ->")),
    "tests/select.test.mjs -> src/bridge/value.mjs");

  const imports = ['import "./mcp.mjs?copy";', 'export * from "./mcp.mjs#another";'];
  write("src/bridge/service.mjs", imports.join("\n"));
  const invalid = check();
  assert.equal(invalid.status, 1);
  for (const specifier of ["./mcp.mjs?copy", "./mcp.mjs#another"]) {
    assert.ok(invalid.stderr.includes("Staged runtime import: src/bridge/service.mjs -> " + specifier), invalid.stderr);
  }
  await assert.rejects(verifyStagedRuntimeImports(root), error =>
    error.message.includes("./mcp.mjs?copy") && error.message.includes("./mcp.mjs#another"));
});

test("source scans include nested JS, TS and declarations but skip directory names and assets", async () => {
  const { root, write } = architectureFixture("ab-source-files-");
  const files = ["entry.mjs", "api.d.ts", "nested/worker.cts", "folder.ts/view.tsx", "node.cjs", "app.mts", "fn.js"];
  for (const file of files) write("src/" + file, "export {};");
  write("src/folder.ts/icon.json", "{}");
  const directory = join(root, "src");
  assert.deepEqual(sourceModuleFiles(directory).sort(), files.map(file => join(directory, file)).sort());
  assert.deepEqual(Object.keys(await moduleInputs(root, ["src"])).sort(), files.map(file => "src/" + file).sort());
});

test("a literal # in an enumerated source filename does not hide a second module", async () => {
  const { root, write } = architectureFixture("ab-literal-hash-");
  const files = ["src/first.mjs", "src/first.mjs#also.mjs"];
  for (const file of files) write(file, "export {};");
  const inputs = await moduleInputs(root, ["src"]);
  assert.deepEqual(Object.keys(inputs).sort(), files);
});

test("runtime imports must remain visible to the build and architecture graphs", async () => {
  const { root, write, check } = architectureFixture("ab-traceable-imports-");
  for (const entry of ["scripts/mesh.mjs", "scripts/scoped-send.mjs", "native/process-tree.mjs"])
    write(entry, "export {};");
  write("scripts/tool.mjs", [
    'import { createRequire } from "node:module";',
    'export const load = path => import(path);',
    'export const read = () => process.getBuiltinModule("node:fs");',
  ].join("\n"));
  write("src/bridge/service.mjs", [
    'export const sample = "import(choice)"; // import(choice)',
    'export const label = "require(file)"; // process.getBuiltinModule("node:fs")',
    'export const call = service => service.require("authorization");',
    'export const access = getService => getService().require("authorization");',
    'export const field = api => api.process.getBuiltinModule("fixture");',
    'export const local = api => api.module.createRequire("fixture");',
    'import host from "node:process";',
    'export const platform = host.platform;',
    'export const read = host => host.getBuiltinModule("fixture");',
    'export const fs = () => import("node:fs");',
    'export const path = () => import(`node:path`);',
    'export const parser = () => import(("node:url"));',
  ].join("\n"));
  await verifyStagedRuntimeImports(root);
  await moduleInputs(root, ["scripts"]);
  for (const path of ["scripts/build-native.mjs", "native/other.mjs", "src/extra.mjs"]) {
    write(path, "export const load = name => import(name);");
    await assert.rejects(moduleInputs(root, ["src", "scripts", "native"]), (error) =>
      error.message.includes("Computed runtime import: " + path + ":"));
    write(path, "export {};");
  }
  write("src/ui/target.ts", "export const value = 1;");
  write("src/ui/view.ts", 'export const load = () => import(("./target" as const) satisfies string);');
  const graph = await moduleInputs(root, ["src"]);
  assert.equal(graph["src/ui/view.ts"].imports[0].path, "src/ui/target.ts");

  write("src/ui/view.ts", "export const load = (id: string) => import(id);");
  await assert.rejects(verifyStagedRuntimeImports(root), /Computed runtime import: src\/ui\/view\.ts:1:/);
  write("src/ui/view.ts", "export {};");
  for (const [file, source] of [
    ["src/bridge/service.mjs", "export const load = choice => import(choice);"],
    ["src/desktop/preload.mjs", "export const load = choice => import /* note */ (choice);"],
    ["src/desktop/window.mjs", "export const load = () => import(globalThis.module);"],
    ["src/ui/view.ts", 'export const load = (name: string) => import(name as "./target");'],
    ["src/ui/view.ts", 'export const load = async () => import(await "./target");'],
    ["scripts/mesh.mjs", "export const load = (choice) => import('./' + choice + '.mjs');"],
    ["native/process-tree.mjs", "export const load = choice => import(`./${choice}.mjs`);"],
  ]) {
    write(file, source);
    await assert.rejects(verifyStagedRuntimeImports(root), (error) =>
      error.message.includes("Computed runtime import") && error.message.includes(file));
    write(file, "export {};");
  }
  for (const [file, source] of [
    ["src/bridge/service.mjs", 'export const db = process.getBuiltinModule("node:sqlite");'],
    ["src/desktop/window.mjs", 'const { getBuiltinModule: load } = process;'],
    ["native/process-tree.mjs", 'export const load = process["getBuiltinModule"];'],
    ["scripts/mesh.mjs", 'import { createRequire as load } from "node:module";'],
    ["scripts/scoped-send.mjs", 'export const load = name => require.resolve(name);'],
    ["src/ui/view.ts", 'export const load = () => require("node:path");'],
    ["src/ui/view.ts", 'export const load = () => (require as typeof require)("node:path");'],
    ["src/ui/view.ts", 'export const load = process["getBuiltinModule" as const];'],
    ["src/bridge/service.mjs", 'import * as host from "module"; const load = host.createRequire(import.meta.url);'],
    ["src/desktop/window.mjs", 'import p from "node:process"; const load = p.getBuiltinModule;'],
    ["src/bridge/service.mjs", 'const host = process; export const load = host.getBuiltinModule;'],
    ["src/desktop/window.mjs", 'export function load(id) { const host = process; return host.getBuiltinModule(id); }'],
    ["src/desktop/window.mjs", 'const m = await import("node:module"); const read = m.createRequire;'],
    ["src/bridge/service.mjs", 'import * as host from "node:process"; host.default.getBuiltinModule("fs");'],
    ["src/bridge/service.mjs", 'const { default: host } = await import("node:process"); host.getBuiltinModule("fs");'],
    ["src/desktop/window.mjs", 'const read = (await import("node:module")).default.createRequire;'],
    ["scripts/scoped-send.mjs", 'export const load = () => (require)("node:fs");'],
  ]) {
    write(file, source);
    await assert.rejects(verifyStagedRuntimeImports(root), (error) =>
      error.message.includes("Indirect runtime import") && error.message.includes(file));
    write(file, "export {};");
  }
  write("src/bridge/service.mjs", "export const load = source => import(source);");
  const invalid = check();
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /Computed runtime import: src\/bridge\/service\.mjs:1:/);
});

test("the build checks both the preload file and the actual emitted metadata", () => {
  const root = fixtureDirectory("ab-preload-");
  const contents = Buffer.from("require('electron')");
  const path = "dist/desktop/preload.cjs";
  const output = { path: join(root, path), contents };
  const entry = {
    entryPoint: "src/desktop/preload.mjs",
    imports: [{ external: true, kind: "require-call", path: "electron" }],
  };
  const verify = (outputs, outputFiles = [output]) => preloadContents(root, { metafile: { outputs }, outputFiles });
  assert.deepEqual(verify({ [path]: entry }), contents);
  for (const outputs of [
    {}, { "wrong.cjs": entry }, { [path]: entry, "extra.cjs": entry },
    { [path]: { ...entry, entryPoint: "other.mjs" } },
  ]) assert.throws(() => verify(outputs), /must be a single script/);
  for (const files of [[], [output, output], [{ ...output, path: join(root, "other.cjs") }], [{ ...output, contents: Buffer.alloc(0) }]])
    assert.throws(() => verify({ [path]: entry }, files), /must be a single script/);
  assert.throws(() => verify({ [path]: { ...entry, imports: [{ external: true, path: "node:fs" }] } }),
    /Sandboxed desktop preload cannot load node:fs/);
});

test("a new source area needs an explicit compiler root even if a script imports it", () => {
  const { write, check } = architectureFixture("ab-source-roots-");
  const feature = "src/extra/feature.ts";
  write(feature, "export const name = 'fixture';");
  write("scripts/read-feature.mjs", 'import "../src/extra/feature.ts";');
  write("src/ui/page.ts", "export {};");
  write("tsconfig.json", JSON.stringify({ compilerOptions, files: ["src/ui/page.ts"] }));
  write("tsconfig.node.json", JSON.stringify({ extends: "./tsconfig.json", files: ["scripts/read-feature.mjs"] }));
  const missing = check();
  assert.equal(missing.status, 1, missing.stdout);
  assert.match(missing.stderr, /Type check missing .*: src\/extra\/feature\.ts/);
  write("tsconfig.json", JSON.stringify({ compilerOptions, files: ["src/ui/page.ts", feature] }));
  const covered = check();
  assert.equal(covered.status, 0, covered.stderr);
});

test("all scripts including new independent tools and imported helpers must be Node project roots", () => {
  const { write, check: inspect } = architectureFixture("ab-release-coverage-");
  const tools = {
    "scripts/build-native.mjs": "",
    "scripts/package.mjs": 'import "./asset-publication.mjs";',
    "scripts/asset-publication.mjs": 'import "./release-helper.mjs";',
    "scripts/release-helper.mjs": "",
    "scripts/prepare-install.mjs": "",
    "scripts/prepare-install-payload.mjs": "",
    "scripts/offline-proof.mjs": 'import "./snapshot-tool.mjs";',
    "scripts/snapshot-tool.mjs": "",
  };
  write("native/process-tree.mjs", "export {};");
  for (const [file, source] of Object.entries(tools)) write(file, source || "export {};");
  const check = (include) => {
    write("tsconfig.node.json", JSON.stringify({ extends: "./tsconfig.json", include }));
    return inspect();
  };
  const complete = check(["native/**/*.mjs", "scripts/**/*.mjs"]);
  assert.equal(complete.status, 0, complete.stderr);
  const partial = check(["native/**/*.mjs", "scripts/offline-proof.mjs"]);
  assert.equal(partial.status, 1, partial.stdout);
  assert.match(partial.stderr, /Type check missing from tsconfig\.node\.json: scripts\/snapshot-tool\.mjs/);
  assert.doesNotMatch(partial.stderr, /Type check missing from tsconfig\.node\.json: scripts\/offline-proof\.mjs/);
  const missing = check(["native/**/*.mjs"]);
  assert.equal(missing.status, 1, missing.stdout);
  for (const file of Object.keys(tools))
    assert.ok(missing.stderr.includes("Type check missing from tsconfig.node.json: " + file), missing.stderr);

  write("package.json", '{"type":"module","devDependencies":{"ghost":false}}');
  write("scripts/release-helper.mjs", 'import "ghost";');
  const invalid = check(["native/**/*.mjs", "scripts/**/*.mjs"]);
  assert.equal(invalid.status, 1, invalid.stdout);
  assert.match(invalid.stderr, /Invalid package\.json devDependencies/);
});

for (const name of ["build", "build-avatar-preview", "make-replay", "package", "check-architecture"]) {
  test(name + " rejects extra arguments before inspecting or changing output", () => {
    const cwd = fixtureDirectory("ab-command-options-");
    const script = join(dirname(checker), name + ".mjs");
    const project = dirname(dirname(checker));
    for (const arg of ["--dry-run", "unexpected"]) {
      // A regression cannot rebuild the developer's checkout or start children.
      const result = spawnSync(process.execPath, [
        "--permission", "--allow-fs-read=" + project, script, arg,
      ], {
        cwd, encoding: "utf8", windowsHide: true, timeout: 10000,
        env: childEnvironment({ TMP: cwd, TEMP: cwd, TMPDIR: cwd, AGENTSBRIDGE_HOME: cwd }),
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /ERR_PARSE_ARGS_(UNKNOWN_OPTION|UNEXPECTED_POSITIONAL)/);
      assert.equal(result.stdout, "");
    }
    assert.deepEqual(readdirSync(cwd), []);
  });
}

test("affected files follow runtime and erased dependencies across multiple changed inputs", () => {
  const { write, check } = architectureFixture("ab-impact-");
  const owner = "src/bridge/a b.mjs";
  const shared = "tests/fixtures/shared.mjs";
  const nested = "tests/deep/one.test.mjs";
  const other = "tests/two.test.mjs";
  const declaration = "tests/node/row.types.ts";
  write(owner, "export const count = 1;");
  write(shared, 'export * from "../../src/bridge/a b.mjs";');
  write(nested, 'import "../fixtures/shared.mjs";');
  write(other, "export {};");
  write(declaration, 'export type Count = typeof import("../fixtures/shared.mjs").count;');
  write("tests/unrelated.test.mjs", "export {};");

  const result = check("--affected", other, "--affected", ".\\src\\bridge\\a b.mjs", "--affected", owner);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    changed: [owner, other],
    runtime: { [shared]: owner, [nested]: shared },
    typeOnly: { [declaration]: shared },
    tests: [nested, other],
    typeTests: [declaration],
    pathHints: [],
  });
  const missing = check("--affected", owner, "--affected", "unknown.mjs");
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /Unknown architecture input: unknown\.mjs/);

  write("tests/fixtures/cycle.mjs", 'import "./cycle.mjs";');
  const invalid = check("--affected", owner);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, "");
  assert.match(invalid.stderr, /Dependency cycle: tests\/fixtures\/cycle\.mjs/);
});

test("affected files list test path hints without inventing imports or claiming dynamic paths", () => {
  const { write, check } = architectureFixture("ab-path-hints-");
  const owner = "src/bridge/fact.mjs";
  const script = "scripts/check fact.mjs";
  const declared = "tests/direct.test.mjs";
  const byPath = "tests/deep/by-path.test.mjs";
  write(owner, "export const fact = 1;");
  write(script, 'import "../src/bridge/fact.mjs";');
  write(declared, 'import "../scripts/check fact.mjs"; const label = "src/bridge/fact.mjs";');
  write(byPath, [
    'const run = join(root, "scripts", "check fact.mjs");',
    'const repeat = "scripts\\\\check fact.mjs";',
    'const url = new URL("../../src/bridge/fact.mjs", import.meta.url);',
  ].join("\n"));
  write("tests/other.test.mjs", [
    'const file = "src/bridge/unused.mjs";',
    'const computed = resolve(root, "src", name, "fact.mjs");',
    '// scripts/check fact.mjs',
  ].join("\n"));
  const result = check("--affected", owner);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.tests, [declared]);
  assert.deepEqual(report.runtime, { [script]: owner, [declared]: script });
  assert.deepEqual(report.pathHints, [
    { test: byPath, file: script, line: 1 },
    { test: byPath, file: owner, line: 3 },
  ]);
});

test("machine-readable graphs keep complete paths and distinguish hints from imports", () => {
  const { write, check } = architectureFixture("ab-graph-json-");
  const source = "scripts/中, 文.mjs";
  const caller = "scripts/item.mjs";
  const suite = "tests/direct.test.mjs";
  const types = "tests/sample.types.ts";
  write(source, "export const fact = 3;");
  write(caller, 'import "./中, 文.mjs"; import "./中, 文.mjs"; import "node:fs";');
  write(types, 'export type Id = typeof import("../scripts/中, 文.mjs").fact;');
  write(suite, [
    'import "../scripts/item.mjs";',
    'const file = "scripts/中, 文.mjs";',
    'const missing = "scripts/unknown.mjs";',
  ].join("\n"));
  const report = check("--graph-json");
  assert.equal(report.status, 0, report.stderr);
  assert.deepEqual(JSON.parse(report.stdout), {
    files: {
      [source]: { runtime: [], type: [] },
      [caller]: { runtime: [source], type: [] },
      [suite]: { runtime: [caller], type: [] },
      [types]: { runtime: [], type: [source] },
    },
    pathHints: [{ test: suite, file: source, line: 2 }],
  });
  for (const args of [["--graph"], ["--affected", source]]) {
    const mixed = check("--graph-json", ...args);
    assert.equal(mixed.status, 1);
    assert.equal(mixed.stdout, "");
    assert.match(mixed.stderr, /Use --graph-json separately/);
  }
  write(source, 'import "./item.mjs";');
  const invalid = check("--graph-json");
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, "");
  assert.match(invalid.stderr, /Dependency cycle:/);
});

test("repository graph reports executable inputs", async (t) => {
  const check = spawnSync(process.execPath, [checker, "--graph-json"], {
    cwd: join(import.meta.dirname, ".."), windowsHide: true, encoding: "utf8",
  });
  assert.ifError(check.error);
  assert.equal(check.status, 0, check.stderr);
  const { files, pathHints } = JSON.parse(check.stdout);
  await t.test("the application, previews and desktop QA point to their own file inputs", () => {
    const sources = {
      "scripts/build.mjs": ["src/desktop/preload.mjs", "src/ui/main.tsx", "src/ui/index.html", "src/ui/LICENSE-Reicon.txt"],
      "scripts/build-avatar-preview.mjs": ["src/ui/avatar-preview.tsx", "src/ui/avatar-preview.html"],
      "scripts/verify-reference-preview.mjs": ["tests/fixtures/reference-preview.tsx"],
    };
    if (process.platform === "win32")
      sources["scripts/desktop-qa-input.mjs"] = ["scripts/native-input-qa.ps1", "scripts/inspect-compact-window.ps1"];
    const inputs = new Set(Object.values(sources).flat());
    for (const [owner, expected] of Object.entries(sources)) {
      const actual = files[owner].runtime.filter(file => inputs.has(file));
      assert.deepEqual(actual.sort(), expected.sort(), owner);
    }
  });

  await t.test("every fixture has a graph consumer or a path reference from a suite", () => {
    const used = new Set(pathHints.map(({ file }) => file));
    for (const { runtime, type } of Object.values(files))
      for (const dependency of [...runtime, ...type]) used.add(dependency);
    const fixtures = Object.keys(files).filter(file => file.startsWith("tests/fixtures/"));
    assert.deepEqual(fixtures.filter(file => !used.has(file)), []);
  });
});

function affectedCSharpSources(folder) {
  const root = join(import.meta.dirname, "..");
  const paths = readdirSync(join(root, folder), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".cs"))
    .map(entry => folder + "/" + entry.name)
    .sort();
  assert.ok(paths.length);
  const check = spawnSync(process.execPath, [checker, ...paths.flatMap(path => ["--affected", path])], {
    cwd: root, windowsHide: true, encoding: "utf8",
  });
  assert.ifError(check.error);
  assert.equal(check.status, 0, check.stderr);
  const { changed, runtime, tests } = JSON.parse(check.stdout);
  assert.deepEqual(changed, paths);
  return { paths, runtime, tests };
}

test("Win32 substitutes lead to the simulation tests without affecting the compiler", () => {
  const { paths, runtime, tests } = affectedCSharpSources("tests/fixtures");
  assert.equal(runtime["tests/fixtures/native-helper.mjs"], paths[0]);
  assert.ok(!Object.hasOwn(runtime, "scripts/build-native.mjs"));
  assert.deepEqual(tests, ["tests/jobhost.test.mjs", "tests/window-input.test.mjs"]);
});

test("native build inputs lead to the compiler and both simulated programs", () => {
  const { paths, runtime, tests } = affectedCSharpSources("native");
  assert.equal(runtime["scripts/build-native.mjs"], paths[0]);
  for (const name of ["native-helpers", "jobhost", "window-input", "build-stamp"])
    assert.ok(tests.includes("tests/" + name + ".test.mjs"), name);
});

test("Windows dependencies use the PowerShell syntax tree without executing the scripts", {
  skip: process.platform !== "win32",
}, () => {
  const { root, write, check } = architectureFixture("ab-script-graph-");
  const entry = "scripts/run.ps1";
  const shared = "scripts/lib/共享 helper.ps1";
  const hash = "scripts/lib/hash.ps1";
  const worker = "scripts/publish.mjs";
  const consumer = "tests/script.test.mjs";
  write(entry, [
    "\uFEFFSet-Content -LiteralPath ran.txt -Value never",
    "# . (Join-Path $PSScriptRoot 'not-an-input.ps1')",
    "$sample = @'",
    ". (Join-Path $PSScriptRoot 'also-ignored.ps1')",
    "'@",
    ". (Join-Path $PSScriptRoot 'lib\\共享 helper.ps1')",
    "& node --version",
    "& node (Join-Path $PSScriptRoot 'publish.mjs') $sample",
  ].join("\n"));
  write(shared, 'if ($enabled) { & (Join-Path $PSScriptRoot "hash.ps1") }');
  write(hash, 'throw "must never run"');
  write(worker, 'throw new Error("must never run");');
  const fixture = "tests/fixtures/run.ps1";
  write(fixture, "param($Target)\nSet-Content -LiteralPath ran.txt -Value never\n. $Target");
  write(consumer, [
    'const file = new URL("../scripts/run.ps1", import.meta.url);',
    'const driver = new URL("./fixtures/run.ps1", import.meta.url);',
  ].join("\n"));
  const graph = check();
  assert.equal(graph.status, 0, graph.stderr);
  assert.ok(graph.stdout.includes(entry + " -> " + shared + ", " + worker), graph.stdout);
  assert.ok(graph.stdout.includes(shared + " -> " + hash), graph.stdout);
  const result = check("--affected", hash);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    changed: [hash], runtime: { [shared]: hash, [entry]: shared }, typeOnly: {},
    tests: [], typeTests: [], pathHints: [{ test: consumer, file: entry, line: 1 }],
  });
  const byFixture = check("--affected", fixture);
  assert.equal(byFixture.status, 0, byFixture.stderr);
  assert.deepEqual(JSON.parse(byFixture.stdout), {
    changed: [fixture], runtime: {}, typeOnly: {},
    tests: [], typeTests: [], pathHints: [{ test: consumer, file: fixture, line: 2 }],
  });
  write(fixture, "if (");
  const malformed = check();
  assert.equal(malformed.status, 1);
  assert.ok(malformed.stderr.includes("PowerShell syntax error: " + fixture + ":1"), malformed.stderr);
  write(fixture, ". $Target");
  for (const [source, expected] of [
    [". (Join-Path $PSScriptRoot 'absent.ps1')", "Missing dependency input: " + hash + " -> scripts/lib/absent.ps1"],
    [". (Join-Path $PSScriptRoot '../run.ps1')", "Dependency cycle: " + hash + " -> " + entry + " -> " + shared + " -> " + hash],
    [". (Join-Path $PSScriptRoot $target)", "Unresolved PowerShell dependency: " + hash + ":1"],
    [". (Join-Path $PSScriptRoot '../publish.mjs')", "Unresolved PowerShell dependency: " + hash + ":1"],
    ["if (", "PowerShell syntax error: " + hash + ":1"],
  ]) {
    write(hash, source);
    const invalid = check("--affected", worker);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
    assert.ok(invalid.stderr.includes(expected), invalid.stderr);
  }
  assert.ok(!readdirSync(root).includes("ran.txt"));
});
