/**
 * @typedef {import("./staged-runtime-imports.mjs").RuntimeImport |
 *   {kind: "type", path: string, external: boolean} |
 *   {kind: "file", path: string, external: false}} GraphImport
 */
/** @typedef {Record<string, {imports: GraphImport[]}>} ModuleGraph */

/** @typedef {{file: string, imports: {target: Vertex, type: boolean}[], users: Vertex[]}} Vertex */

// Kosaraju's two passes keep the work linear even for deep import chains.
// The explicit stack records when each dependency list is finished.
/** @param {Iterable<Vertex>} vertices */
function* components(vertices) {
  /** @type {Vertex[]} */
  const order = [];
  /** @type {Set<Vertex>} */
  const seen = new Set();
  for (const root of vertices) {
    if (seen.has(root)) continue;
    const stack = [{ vertex: root, finished: false }];
    for (let frame = stack.pop(); frame; frame = stack.pop()) {
      const { vertex, finished } = frame;
      if (finished) order.push(vertex);
      else if (!seen.has(vertex)) {
        seen.add(vertex);
        stack.push({ vertex, finished: true });
        for (const { target } of vertex.imports)
          if (!seen.has(target)) stack.push({ vertex: target, finished: false });
      }
    }
  }
  // Walk users in reverse finish order. A vertex leaves seen exactly once.
  for (const root of order.reverse()) {
    if (!seen.delete(root)) continue;
    const group = new Set([root]);
    for (const vertex of group)
      for (const user of vertex.users) if (seen.delete(user)) group.add(user);
    yield group;
  }
}

/**
 * Keep one edge back to a root for each importer. A cycle witness needs
 * only the return path within its component. Change queries use all users.
 * @param {Vertex[]} roots @param {Set<Vertex>} [group] @param {Vertex} [until]
 */
function traceUsers(roots, group, until) {
  /** @type {Map<Vertex, Vertex>} */
  const next = new Map();
  for (const root of roots) next.set(root, root);
  for (const [vertex] of next) {
    if (vertex === until) break;
    for (const user of vertex.users)
      if ((!group || group.has(user)) && !next.has(user)) next.set(user, vertex);
  }
  return next;
}

/** @param {Set<Vertex>} group @param {Vertex} from @param {Vertex} to */
function cycleThrough(group, from, to) {
  const next = traceUsers([from], group, to);
  const path = [from.file];
  for (let vertex = to; vertex !== from;) {
    path.push(vertex.file);
    const step = next.get(vertex);
    if (!step) throw new Error("Missing return path in dependency component");
    vertex = step;
  }
  // Rotate to a stable starting file without changing the direction.
  const first = path.reduce((a, b) => a < b ? a : b);
  const index = path.indexOf(first);
  return [...path.slice(index), ...path.slice(0, index), first].join(" -> ");
}

/** @param {ModuleGraph} graph @param {string[]} [changes] */
export function analyzeDependencies(graph, changes = []) {
  const changed = [...new Set(changes)].sort();
  const files = Object.keys(graph);
  // Stable ties when multiple importers give equally short paths.
  if (changed.length) files.sort();
  /** @type {Map<string, string>} */
  const runtime = new Map();
  /** @type {Map<string, string>} */
  const typeOnly = new Map();
  /** @type {Set<string>} */
  const problems = new Set();
  // Report a witness in each cyclic runtime component and, independently,
  // each full component with an internal type edge. A type edge entering
  // a runtime cycle from outside the component is not itself cyclic.
  for (const includeTypes of [false, true]) {
    /** @type {Map<string, Vertex>} */
    const vertices = new Map();
    for (const file of files) vertices.set(file, { file, imports: [], users: [] });
    for (const source of vertices.values()) {
      for (const { path, kind, external } of graph[source.file]?.imports ?? []) {
        const type = kind === "type";
        if (external || (type && !includeTypes)) continue;
        const target = vertices.get(path);
        if (!target) {
          problems.add(`Missing dependency input: ${source.file} -> ${path}`);
          continue;
        }
        source.imports.push({ target, type });
        target.users.push(source);
      }
    }
    for (const group of components(vertices.values())) {
      for (const source of group) {
        const edge = source.imports.find(({ target, type }) => type === includeTypes && group.has(target));
        if (!edge) continue;
        const label = includeTypes ? "Type dependency cycle" : "Dependency cycle";
        problems.add(`${label}: ${cycleThrough(group, source, edge.target)}`);
        break;
      }
    }
    if (!changed.length) continue;
    const roots = [];
    for (const file of changed) {
      const root = vertices.get(file);
      if (root) roots.push(root);
      else problems.add(`Unknown architecture input: ${file}`);
    }
    // Prefer a runtime chain even if an erased shortcut is shorter.
    for (const [source, via] of traceUsers(roots)) {
      if (source === via || runtime.has(source.file)) continue;
      (includeTypes ? typeOnly : runtime).set(source.file, via.file);
    }
  }
  return { problems, changed, runtime, typeOnly };
}
