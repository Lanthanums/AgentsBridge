import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import ts from "typescript";
import { sourceModuleFiles } from "../scripts/source-files.mjs";
import { readTypeProject } from "../scripts/type-contracts.mjs";

const root = join(import.meta.dirname, "..");
const contracts = ["tsconfig.json", "tsconfig.node.json"];

test("compiler environments declare the packages that supply their ambient types", () => {
  const { dependencies, devDependencies } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const declared = { ...dependencies, ...devDependencies };
  for (const file of readdirSync(root).filter((name) => /^tsconfig(\.[\w-]+)?\.json$/.test(name))) {
    const config = join(root, file);
    const { options } = readTypeProject(config);
    for (const name of options.types ?? []) {
      const result = ts.resolveTypeReferenceDirective(name, config, options, ts.sys);
      const provider = result.resolvedTypeReferenceDirective?.packageId?.name;
      assert.ok(provider, `${file}: cannot resolve the type package for ${name}`);
      assert.ok(Object.hasOwn(declared, provider), `${file}: declare ${provider} directly`);
    }
  }
});

test("declaration modules keep unmarked helpers private", () => {
  const unexpected = new Set();
  for (const config of contracts) {
    const { fileNames, options } = readTypeProject(join(root, config));
    const program = ts.createProgram(fileNames, options);
    const types = program.getTypeChecker();
    for (const file of fileNames.filter(path => path.endsWith(".d.ts"))) {
      const source = program.getSourceFile(file);
      assert.ok(source, file);
      const module = types.getSymbolAtLocation(source);
      if (!module) continue;
      for (const symbol of types.getExportsOfModule(module)) {
        for (const declaration of symbol.declarations ?? []) {
          if (declaration.getSourceFile() !== source || ts.isExportAssignment(declaration) ||
              ts.isExportSpecifier(declaration) || ts.isNamespaceExport(declaration)) continue;
          if (!(ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export))
            unexpected.add(file + " exports " + symbol.name);
        }
      }
    }
  }
  assert.deepEqual([...unexpected], []);
});

test("negative contract tests do not rely on unused declarations to trigger diagnostics", () => {
  for (const config of contracts) {
    const { fileNames, options } = readTypeProject(join(root, config));
    // An unused variable can consume @ts-expect-error after an actual type regression.
    const program = ts.createProgram(fileNames, { ...options, noUnusedLocals: false, noUnusedParameters: false });
    const fixtures = fileNames.filter((file) => file.endsWith(".types.ts"));
    assert.ok(fixtures.length, config);
    for (const file of fixtures) {
      const source = program.getSourceFile(file);
      assert.ok(source, file);
      const diagnostics = program.getSemanticDiagnostics(source);
      assert.deepEqual(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")), [], file);
    }
  }
});

// Runtime tests deliberately feed incomplete or invalid values to the
// application. Check their bindings without typing the mocks as production
// implementations. This also sees references in callbacks that never run.
test("runtime suites and fixture modules use declared bindings", () => {
  const { options } = readTypeProject(join(root, "tsconfig.node.json"));
  const files = sourceModuleFiles(join(root, "tests")).filter(file => file.endsWith(".mjs"));
  assert.ok(files.includes(import.meta.filename));
  const program = ts.createProgram(files, options);
  const bindingErrors = new Set([
    2304, 2552, 2662, 2663, 18004, // missing name, suggested member or shorthand value
    1192, 2305, 2306, 2459, 2613, 2614, 2724, // module or export not found
    2448, 2451, 2454, // duplicate or premature use
    6133, 6192, 6196, 6198, // unused binding, import or destructuring
  ]);
  const problems = [];
  for (const file of files) {
    const source = program.getSourceFile(file);
    assert.ok(source, file);
    for (const diagnostic of program.getSemanticDiagnostics(source)) {
      if (!bindingErrors.has(diagnostic.code)) continue;
      const { line, character } = source.getLineAndCharacterOfPosition(diagnostic.start);
      const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
      problems.push(`${relative(root, file)}:${line + 1}:${character + 1} TS${diagnostic.code} ${message}`);
    }
  }
  assert.deepEqual(problems, []);
});
