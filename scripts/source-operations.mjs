import { isBuiltin } from "node:module";
import ts from "typescript";

/** @param {ts.Expression} value */
export function runtimeExpression(value) {
  // Only peel syntax erased before execution. A call, await or computed
  // value cannot turn into a literal just because its type is a literal.
  while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) ||
      ts.isSatisfiesExpression(value) || ts.isNonNullExpression(value) || ts.isTypeAssertionExpression(value))
    value = value.expression;
  return value;
}

/** @param {ts.Expression | undefined} value */
export function literalText(value) {
  if (!value) return;
  const literal = runtimeExpression(value);
  return ts.isStringLiteralLike(literal) ? literal.text : undefined;
}

// Awaited imports can own operations, but await is not erased syntax.
/** @param {ts.Expression} value */
function receiver(value) {
  value = runtimeExpression(value);
  while (ts.isAwaitExpression(value)) value = runtimeExpression(value.expression);
  return value;
}

/** @param {ts.Expression} node */
export function member(node) {
  node = runtimeExpression(node);
  if (ts.isPropertyAccessExpression(node))
    return { name: node.name.text, owner: node.expression };
  if (ts.isElementAccessExpression(node)) {
    const name = literalText(node.argumentExpression);
    if (name !== undefined) return { name, owner: node.expression };
  }
  return undefined;
}

/** @param {ts.BindingElement} element */
function bindingKey(element) {
  if (element.dotDotDotToken) return;
  const key = element.propertyName ?? element.name;
  if (ts.isIdentifier(key) || ts.isStringLiteral(key)) return key.text;
  if (ts.isComputedPropertyName(key)) return literalText(key.expression);
  return undefined;
}

/** @param {string | undefined} name */
function moduleNamespace(name) {
  if (name === undefined) return;
  return isBuiltin(name) || name === "playwright" ? name.replace(/^node:/, "") : undefined;
}

/** @param {string | undefined} provider @param {string | undefined} name */
function namespaceMember(provider, name) {
  // Follow known namespaces only. A child handle named fixture.process,
  // for example, does not expose Node's process operations.
  if (provider === "globalThis" || provider === "window" || provider === "self")
    return name === "global" ? "globalThis" : name;
  if (name === "default") return moduleNamespace(provider);
  if (provider === "playwright" && name === "chromium") return "chromium";
  if (provider === "fs" && name === "promises") return "fs/promises";
  if (provider === "timers" && name === "promises") return "timers/promises";
  if (provider === "timers/promises" && name === "setTimeout") return "timers/promises.setTimeout";
  if (provider === "process" && name === "env") return "process.env";
  return undefined;
}

// Staged inputs have no compiler project. Bind their own declarations only,
// without loading dependencies or looking for another tsconfig.
/** @param {ts.SourceFile} source */
function localChecker(source) {
  const options = { noLib: true, noResolve: true, types: [], allowJs: true };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (file) => file === source.fileName ? source : undefined;
  return ts.createProgram([source.fileName], options, host).getTypeChecker();
}

/** @param {ts.SourceFile} source @param {() => ts.TypeChecker} [projectChecker] */
export function operationInspector(source, projectChecker) {
  // Import names and constant bindings are lexical. Resolve declarations
  // lazily so shadowed names and aliases used before a function runs work
  // without maintaining our own stack of JavaScript scopes.
  /** @type {Map<ts.Symbol, string | undefined>} */
  const aliases = new Map();
  /** @type {ts.TypeChecker | undefined} */
  let checker;

  /** @param {ts.Declaration} declaration @returns {string | undefined} */
  function provider(declaration) {
    if (ts.isImportClause(declaration) || ts.isImportSpecifier(declaration) || ts.isNamespaceImport(declaration)) {
      const clause = ts.isImportClause(declaration) ? declaration :
        ts.isNamespaceImport(declaration) ? declaration.parent : declaration.parent.parent;
      if (clause.isTypeOnly) return;
      const name = moduleNamespace(literalText(clause.parent.moduleSpecifier));
      if (!ts.isImportSpecifier(declaration)) return name;
      if (declaration.isTypeOnly) return;
      const key = (declaration.propertyName ?? declaration.name).text;
      return namespaceMember(name, key);
    }
    const item = ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)
      ? declaration : undefined;
    const binding = item ? item.parent.parent : declaration;
    if (!ts.isVariableDeclaration(binding) || !binding.initializer || !ts.isVariableDeclarationList(binding.parent) ||
        !(binding.parent.flags & ts.NodeFlags.Const)) return;
    const from = namespace(binding.initializer);
    return item ? namespaceMember(from, bindingKey(item)) : from;
  }

  /** @param {ts.Expression} value @returns {string | undefined} */
  function namespace(value) {
    value = receiver(value);
    if (ts.isIdentifier(value)) {
      checker ??= projectChecker?.() ?? localChecker(source);
      const symbol = checker.getSymbolAtLocation(value);
      const declaration = symbol?.declarations?.[0];
      // In JS, a property assignment such as process.env.NAME = value can
      // synthesize a declaration for the receiver. It is not a local binding.
      if (!symbol || !declaration || ts.isIdentifier(declaration) || declaration.getSourceFile() !== source)
        return namespaceMember("globalThis", value.text);
      if (!aliases.has(symbol)) {
        aliases.set(symbol, undefined); // A cyclic initializer is not a namespace.
        aliases.set(symbol, provider(declaration));
      }
      return aliases.get(symbol);
    }
    if (ts.isCallExpression(value) && value.expression.kind === ts.SyntaxKind.ImportKeyword)
      return moduleNamespace(literalText(value.arguments[0]));
    const access = member(value);
    if (!access) return;
    return namespaceMember(namespace(access.owner), access.name);
  }

  // Most operations do not need a binding lookup, especially during staging.
  /** @param {ts.Node} node @param {(name: string, owner?: () => string | undefined) => void} check */
  function inspect(node, check) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text.replace(/^node:/, "");
      const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
      const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly;
      if (bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings)) && !typeOnly)
        for (const item of bindings.elements)
          if (!item.isTypeOnly) check((item.propertyName ?? item.name).text, () => specifier);
      return;
    }
    const expression = ts.isCallExpression(node) ? node.expression :
      ts.isVariableDeclaration(node) ? node.initializer : undefined;
    if (!expression) return;
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)) {
      for (const element of node.name.elements) {
        const name = bindingKey(element);
        if (name !== undefined) check(name, () => namespace(expression));
      }
      return;
    }
    let value = expression;
    let method = member(value);
    if (method && ["bind", "call", "apply"].includes(method.name)) {
      value = method.owner;
      method = member(value);
    }
    value = runtimeExpression(value);
    if (ts.isIdentifier(value)) check(value.text);
    else if (method) {
      const { name, owner: target } = method;
      check(name, () => namespace(target));
    }
  }

  return { namespace, inspect };
}
