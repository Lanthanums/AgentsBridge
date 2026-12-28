import { readFileSync } from "node:fs";
import { extname, posix, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { isSourceModule, isTestEntry, isTypeTest } from "./source-files.mjs";
import { literalText, member, operationInspector, runtimeExpression } from "./source-operations.mjs";
import { emittedImports } from "./staged-runtime-imports.mjs";
import { bridgeDirectory, desktopBundle } from "./build-stamp.mjs";

/** @typedef {import("./dependency-graph.mjs").GraphImport} GraphImport */
/** @typedef {import("./dependency-graph.mjs").ModuleGraph} ModuleGraph */

/** @param {ts.Node} node */
function specifier(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isJSDocImportTag(node))
    return node.moduleSpecifier;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isExternalModuleReference(node)) return node.expression;
  return undefined;
}

const processOwners = new Set(["native/process-tree.mjs", "src/bridge/process.mjs"]);

// Runtime modules pass overrides to the process they launch. Tests and
// verification scripts can scope a temporary override to a single run.
/** @param {ts.Node} node @param {ReturnType<typeof operationInspector>} operations */
function modifiedProcessScope(node, operations) {
  /** @param {ts.Expression} target */
  function scopeOf(target) {
    const provider = operations.namespace(target);
    if (provider === "globalThis") return "global";
    if (provider === "process.env") return "environment";
    return undefined;
  }
  if (ts.isCallExpression(node)) {
    const target = node.arguments[0];
    const call = member(node.expression);
    if (!target || !call) return;
    if ((["assign", "defineProperty", "defineProperties"].includes(call.name) && operations.namespace(call.owner) === "Object") ||
        (["set", "defineProperty", "deleteProperty"].includes(call.name) && operations.namespace(call.owner) === "Reflect"))
      return scopeOf(target);
    return;
  }
  let target;
  if (ts.isDeleteExpression(node)) target = node.expression;
  else if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) target = node.left;
  else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken))
    target = node.operand;
  if (!target) return;
  target = runtimeExpression(target);
  return scopeOf(target) ?? ((ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))
    ? scopeOf(target.expression) : undefined);
}

const rawDirectoryCreator = /^mkdtemp(?:Disposable)?(?:Sync)?$/;
const rawCopy = /^(?:cp|copyFile)(?:Sync)?$/;
const rawWrite = /^(?:(?:writeFile|appendFile)(?:Sync)?|createWriteStream)$/;
const artifactProducers = new Set([
  "scripts/build.mjs", "scripts/build-native.mjs", "scripts/build-avatar-preview.mjs",
  "scripts/package.mjs", "scripts/package-integrity.mjs", "scripts/prepare-install-payload.mjs",
  "scripts/asset-publication.mjs", "scripts/desktop-package.mjs", "scripts/release-native.mjs",
]);

/** @param {ts.Node} node */
function asyncWaitPredicate(node) {
  if (!ts.isCallExpression(node) || member(node.expression)?.name !== "waitForFunction") return false;
  if (!node.arguments[0]) return false;
  const callback = runtimeExpression(node.arguments[0]);
  return (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
    ts.getModifiers(callback)?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword);
}

// Racing a Node delay directly leaves it running after the other
// receipt settles. A single event-loop turn is not a timeout.
/** @param {ts.CallExpression} node @param {ReturnType<typeof operationInspector>} operations */
function racesTimeout(node, operations) {
  const method = member(node.expression);
  if (method?.name !== "race" || operations.namespace(method.owner) !== "Promise") return false;
  const values = node.arguments[0] && runtimeExpression(node.arguments[0]);
  if (!values || !ts.isArrayLiteralExpression(values)) return false;
  return values.elements.some(item => {
    let call = runtimeExpression(item);
    while (ts.isCallExpression(call)) {
      if (operations.namespace(call.expression) === "timers/promises.setTimeout") return true;
      const chain = member(call.expression);
      if (!chain || !["then", "catch", "finally"].includes(chain.name)) break;
      call = runtimeExpression(chain.owner);
    }
    return false;
  });
}

// TypeScript parses effective directives (including comment position and
// precedence), but does not expose these SourceFile fields in its public types.
// Fail on an incompatible parser instead of silently allowing suppressions.
/** @param {ts.SourceFile} source @param {boolean} typeTest @param {(reason: string, position: number) => void} report */
function inspectDirectives(source, typeTest, report) {
  const unsupported = `Unsupported type-check directives in TypeScript ${ts.version}`;
  if (!("checkJsDirective" in source) || !("commentDirectives" in source) ||
      !("CommentDirectiveType" in ts) || !isJsonObject(ts.CommentDirectiveType))
    throw new Error(unsupported);
  const { checkJsDirective: check, commentDirectives: comments } = source;
  if (check !== undefined) {
    if (!isJsonObject(check) || typeof check.enabled !== "boolean" || typeof check.pos !== "number")
      throw new Error(unsupported);
    if (!check.enabled) report("Suppressed type check (@ts-nocheck)", check.pos);
  }
  if (comments === undefined) return;
  if (!Array.isArray(comments)) throw new Error(unsupported);
  const { ExpectError, Ignore } = ts.CommentDirectiveType;
  for (const entry of comments) {
    if (!isJsonObject(entry) || !isJsonObject(entry.range) || typeof entry.range.pos !== "number" ||
        typeof entry.type !== "number" || (entry.type !== ExpectError && entry.type !== Ignore))
      throw new Error(unsupported);
    const expected = entry.type === ExpectError;
    if (expected && typeTest) continue;
    report(`Suppressed type check (@ts-${expected ? "expect-error" : "ignore"})`, entry.range.pos);
  }
}

/** @param {string} config */
export function readTypeProject(config) {
  const project = ts.getParsedCommandLineOfConfigFile(resolve(config), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    },
  });
  if (!project) throw new Error(`Cannot read type project: ${config}`);
  if (project.errors.length)
    throw new Error(project.errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n")).join("\n"));
  return project;
}

// Read merged options. Some checks need explicit opt-in while the compiler
// or strict enables the others by default unless individually disabled.
const requiredChecks = [
  "strict", "checkJs", "noUncheckedIndexedAccess", "noEmit", "erasableSyntaxOnly",
  "noUnusedLocals", "noUnusedParameters", "noImplicitReturns", "noFallthroughCasesInSwitch",
];
const defaultChecks = [
  "forceConsistentCasingInFileNames",
  "noImplicitAny", "noImplicitThis", "strictNullChecks", "strictFunctionTypes",
  "strictBindCallApply", "strictPropertyInitialization", "strictBuiltinIteratorReturn",
  "useUnknownInCatchVariables", "alwaysStrict",
];

/** @param {string} config @param {Set<string>} problems */
function checkedProject(config, problems) {
  const { options, fileNames } = readTypeProject(config);
  const disabled = [
    ...requiredChecks.filter((key) => !options[key]),
    ...defaultChecks.filter((key) => options[key] === false),
    ...["noCheck", "skipLibCheck"].filter((key) => options[key]),
  ];
  for (const key of disabled) problems.add(`Disabled compiler check: ${config} ${key}`);
  // Check roots so a module cannot silently lose coverage when its last import disappears.
  const roots = new Set(fileNames.map((name) => relative(process.cwd(), name).split(sep).join("/")));
  /** @param {string} name */
  const canonical = (name) => ts.sys.useCaseSensitiveFileNames ? name : name.toLowerCase();
  const cache = ts.createModuleResolutionCache(process.cwd(), canonical, options);
  const program = ts.createProgram(fileNames, options);
  /** @param {string} file @param {string} name @param {ts.ResolutionMode} [mode] */
  const resolveTypes = (file, name, mode) =>
    ts.resolveTypeReferenceDirective(name, file, options, ts.sys, undefined, undefined, mode).resolvedTypeReferenceDirective;
  return {
    /** @param {string} file */
    source: (file) => program.getSourceFile(file),
    checker: () => program.getTypeChecker(),
    /** @param {string} file @param {string} name */
    resolveModule: (file, name) => ts.resolveModuleName(name, file, options, ts.sys, cache).resolvedModule,
    resolveTypes,
    ambientPackages: (options.types ?? []).flatMap(name => resolveTypes(config, name)?.packageId?.name ?? []),
    /** @param {string} file */
    hasRoot: file => roots.has(file),
    /** @param {string} file */
    requireRoot(file) {
      if (!roots.has(file)) problems.add(`Type check missing from ${config}: ${file}`);
    },
  };
}

// A helper used by a verification script runs in the script's environment.
// Follow the bundler's runtime edges before adding erased type references.
// Forbidden imports of test entries are diagnosed at the importing site.
/** @param {import("esbuild").Metafile["inputs"]} inputs */
function scriptSources(inputs) {
  const scripts = new Set(Object.keys(inputs).filter(file => file.startsWith("scripts/")));
  for (const file of scripts) {
    for (const { path, external } of inputs[file]?.imports ?? []) {
      if (!external && path.startsWith("tests/") && !isTestEntry(path)) scripts.add(path);
    }
  }
  return scripts;
}

// A test may start a copied script or examine a source file by path.
// These literals are search hints only. They never become graph edges.
/** @param {ts.Node} node @param {ts.Node | undefined} parent */
function testPathLiteral(node, parent) {
  if (ts.isStringLiteralLike(node)) {
    if (parent && specifier(parent) === node) return;
    if (parent && ts.isCallExpression(parent)) {
      const call = parent.expression;
      if (call.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(call) && call.text === "require")) return;
    }
    return node.text;
  }
  if (!ts.isCallExpression(node)) return;
  const name = ts.isIdentifier(node.expression) ? node.expression.text : member(node.expression)?.name;
  if (name !== "join" && name !== "resolve") return;
  const parts = [];
  for (let i = node.arguments.length - 1; i >= 0; i--) {
    const part = literalText(node.arguments[i]);
    if (part === undefined) break;
    parts.push(part);
  }
  return parts.length > 1 ? parts.reverse().join("/") : undefined;
}

// Walk each source once, including leading JSDoc. The compiler projects
// decide how each distinct specifier resolves, independently of syntax rules.
/**
 * @param {{file: string, source: ts.SourceFile, checker?: () => ts.TypeChecker,
 *   typeTest: boolean, script: boolean, problems: Set<string>, paths?: Map<string, number>}} context
 * @param {(name: string) => void} reference
 */
function inspectSyntax({ file, source, checker, typeTest, script, problems, paths }, reference) {
  const recorded = new Set();
  const operations = operationInspector(source, checker);
  const checkBridge = file.startsWith("src/ui/") && file !== "src/ui/main.tsx";
  const checkDirectories = file !== "scripts/temporary-directory.mjs";
  const checkSignals = !processOwners.has(file);

  /** @param {string} reason @param {number} position */
  function report(reason, position) {
    const { line, character } = source.getLineAndCharacterOfPosition(position);
    problems.add(`${reason}: ${file}:${line + 1}:${character + 1}`);
  }

  inspectDirectives(source, typeTest, report);

  /** @param {ts.Node} node @param {string | undefined} owner */
  function inspectBridge(node, owner) {
    if (owner === "window" || owner === "globalThis" || owner === "self")
      report("Global renderer bridge", node.getStart(source));
  }

  /** @param {ts.Node} node @param {ts.Node} [parent] */
  function inspect(node, parent) {
    if (paths) {
      const text = testPathLiteral(node, parent)?.replaceAll("\\", "/");
      if (text?.includes("/")) {
        const path = /^\.{1,2}\//.test(text) ? posix.join(posix.dirname(file), text) : posix.normalize(text);
        if (!paths.has(path)) paths.set(path, source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
      }
    }
    if (checkBridge && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) {
      const access = member(node);
      if (access?.name === "bridge") inspectBridge(node, operations.namespace(access.owner));
    }
    if (ts.isCallExpression(node) || ts.isVariableDeclaration(node) ||
        ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      operations.inspect(node, (name, owner) => {
        if (checkBridge && name === "bridge" && ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name))
          inspectBridge(node, owner?.());
        if (name === "syncBuiltinESMExports" && isTestEntry(file) && owner?.() === "module")
          report("Unscoped builtin mock", node.getStart(source));
        if (checkDirectories && rawDirectoryCreator.test(name))
          report("Unmanaged directory", node.getStart(source));
        const copy = script && rawCopy.test(name) && !(file === "scripts/artifact-files.mjs" && name === "copyFileSync");
        const write = artifactProducers.has(file) && rawWrite.test(name);
        if (copy || write) {
          const provider = owner?.();
          if (provider === "fs" || provider === "fs/promises")
            report(copy ? "Unmanaged artifact copy" : "Unmanaged artifact write", node.getStart(source));
        }
        if (script && file !== "scripts/browser-run.mjs") {
          if (name === "launch" && owner?.() === "chromium")
            report("Unmanaged Chromium launch", node.getStart(source));
          if (name === "screenshot") report("Unmanaged screenshot output", node.getStart(source));
        }
        // Only paging diagnostics inventory all windows. Other scripts use
        // the handle paired with the verified renderer, even inside map().
        if (script && (
          (name === "browserWindow" && file !== "scripts/desktop-qa-target.mjs") ||
          (name === "getAllWindows" && !(file === "scripts/desktop-qa-interaction.mjs" &&
            ts.isCallExpression(node) && parent && ts.isPropertyAccessExpression(parent) && parent.name.text === "map"))
        )) report("Unverified desktop window", node.getStart(source));
        if (checkSignals && name === "kill" && owner?.() === "process")
          report("Unmanaged process signal", node.getStart(source));
      });
    }
    if ((script || file.startsWith("tests/")) && ts.isCallExpression(node) && racesTimeout(node, operations))
      report("Unmanaged timeout race", node.getStart(source));
    const scope = modifiedProcessScope(node, operations);
    if (scope === "environment" && file !== "scripts/verification-run.mjs") {
      const verification = script || file.startsWith("tests/");
      report(verification ? "Unscoped verification environment" : "Runtime environment mutation", node.getStart(source));
    }
    if (script) {
      if (scope === "global") report("Unscoped script global", node.getStart(source));
      if (asyncWaitPredicate(node)) report("Async waitForFunction predicate", node.getStart(source));
    }
    if (node.kind === ts.SyntaxKind.AnyKeyword)
      report("Explicit any", node.getStart(source));
    const name = specifier(node);
    if (name && ts.isStringLiteral(name) && !recorded.has(name.text)) {
      recorded.add(name.text);
      reference(name.text);
    }
    // forEachChild skips JSDoc. getJSDocCommentsAndTags omits earlier
    // declarations in a group. Only inspect syntax children with leading docs.
    if (source.text.slice(node.getFullStart(), node.getStart(source)).includes("/**"))
      for (const child of node.getChildren(source)) if (ts.isJSDoc(child)) inspect(child, node);
    ts.forEachChild(node, (child) => inspect(child, node));
  }
  inspect(source);
}

// esbuild drops type references, including ordinary imports used solely in annotations.
// Shared inputs can resolve the same name differently in each compiler project.
/** @param {import("esbuild").Metafile["inputs"]} inputs @param {{testPaths?: boolean}} [options] */
export function inspectTypeContracts(inputs, { testPaths = false } = {}) {
  /** @type {{test: string, file: string, line: number}[]} */
  const pathHints = [];
  const root = process.cwd();
  /** @type {Set<string>} */
  const problems = new Set();
  const renderer = checkedProject("tsconfig.json", problems);
  const host = checkedProject("tsconfig.node.json", problems);
  /** @type {ModuleGraph} */
  const graph = { ...inputs };
  const scripts = scriptSources(inputs);

  for (const [file, { imports }] of Object.entries(inputs)) {
    if (!isSourceModule(file)) continue;
    const uiFixture = file.startsWith("tests/fixtures/") && file.endsWith(".tsx");
    const typeTest = isTypeTest(file);
    if (typeTest) (file.startsWith("tests/node/") ? host : renderer).requireRoot(file);
    else if (/^src\/[^/]+\.d\.ts$/.test(file)) {
      renderer.requireRoot(file);
      host.requireRoot(file);
    } else if (file.startsWith("src/ui/") || uiFixture) renderer.requireRoot(file);
    else if (file.startsWith("integration/") || file.startsWith(bridgeDirectory + "/") ||
        file.startsWith("native/") || file.startsWith("scripts/") ||
        file.startsWith(desktopBundle.source + "/"))
      host.requireRoot(file);
    else if (file.startsWith("src/") && !renderer.hasRoot(file) && !host.hasRoot(file))
      problems.add(`Type check missing from tsconfig.json or tsconfig.node.json: ${file}`);
    const containingFile = resolve(file);
    const projects = [renderer, host].filter((project) => project.source(containingFile));
    const checker = projects[0]?.checker;
    const source = projects[0]?.source(containingFile) ??
      ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
    const typed = /\.[cm]?tsx?$/.test(file);
    if (file.startsWith("src/ui/") && !/\.tsx?$/.test(file))
      problems.add(`Renderer source must be TypeScript: ${file}`);
    // Test files outside both compiler projects still participate in dependency checks.
    if (!projects.length) projects.push(file.startsWith("src/ui/") || uiFixture ? renderer : host);
    // An erased TS import can survive in the metafile as an unresolved relative
    // or package-alias specifier. Resolve it like an explicit import type.
    let runtime = imports.filter(({ path, external }) =>
      !typed || !external || (!path.startsWith(".") && !path.startsWith("#")),
    );
    const runtimeNames = new Set(runtime.map((entry) => entry.original ?? entry.path));
    const mappedAliases = new Set();
    const targets = new Set(runtime.map((entry) => entry.path));
    /** @type {GraphImport[]} */
    const edges = [];

    /** @param {string} name @param {ts.ResolvedModule | ts.ResolvedTypeReferenceDirective | undefined} resolved */
    function addType(name, resolved) {
      // Styles and other non-code imports are already resolved by the bundler.
      const target = resolved?.resolvedFileName;
      if (!target && runtimeNames.has(name)) return;
      const external = !target || Boolean(resolved?.isExternalLibraryImport);
      const path = external ? name : relative(root, target).split(sep).join("/");
      if ((!external && !Object.hasOwn(graph, path)) ||
          (!target && (name.startsWith(".") || name.startsWith("#")))) {
        problems.add(`Untracked type input: ${file} -> ${name}`);
        return;
      }
      if (typed && !external && runtime.some((entry) => entry.external && entry.path === name))
        mappedAliases.add(name);
      if (targets.has(path)) return;
      targets.add(path);
      edges.push({ kind: "type", path, external });
    }

    // Triple-slash paths are relative to this file, even without "./". Type
    // packages use their own resolver. Neither is an import declaration.
    for (const project of projects) {
      for (const { fileName } of source.referencedFiles) {
        const path = ts.resolveTripleslashReference(fileName, containingFile);
        const resolved = extname(path) ? undefined : project.resolveModule(containingFile, path);
        addType(fileName, resolved ?? { resolvedFileName: path });
      }
      for (const { fileName, resolutionMode } of source.typeReferenceDirectives)
        addType(fileName, project.resolveTypes(containingFile, fileName, resolutionMode));
    }

    /** @type {Map<string, number> | undefined} */
    const paths = testPaths && isTestEntry(file) && !typeTest ? new Map() : undefined;
    inspectSyntax({ file, source, checker, typeTest, script: scripts.has(file), problems, paths }, name => {
      for (const project of projects) addType(name, project.resolveModule(containingFile, name));
    });
    if (paths) {
      // The query matches these candidates against the complete graph,
      // including files from the Windows script parser.
      for (const [path, line] of paths) pathHints.push({ test: file, file: path, line });
    }
    if (mappedAliases.size) {
      const emitted = emittedImports(file, source.text);
      runtime = runtime.filter(({ path, external }) => !external || !mappedAliases.has(path) || emitted.has(path));
    }
    if (edges.length || runtime.length !== imports.length)
      graph[file] = { ...inputs[file], imports: [...runtime, ...edges] };
  }
  return { graph, problems, scripts, pathHints, ambientPackages: [...renderer.ambientPackages, ...host.ambientPackages] };
}
