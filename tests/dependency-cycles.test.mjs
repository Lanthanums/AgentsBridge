import assert from "node:assert/strict";
import test from "node:test";
import { analyzeDependencies } from "../scripts/dependency-graph.mjs";

test("report runtime and type cycles independently on every three-file graph", () => {
  const files = ["a", "b", "c"];
  // Every simple directed cycle up to rotation, including self-imports.
  const paths = ["aa", "bb", "cc", "aba", "aca", "bcb", "abca", "acba"];
  for (let code = 0; code < 3 ** 9; code++) {
    const graph = {};
    let digits = code;
    for (const file of files) {
      const imports = [];
      for (const path of files) {
        const value = digits % 3;
        digits = Math.floor(digits / 3);
        if (value) imports.push({ path, kind: value === 1 ? "import-statement" : "type" });
      }
      graph[file] = { imports };
    }
    const cycles = new Map();
    for (const path of paths) {
      const edges = [...path.slice(1)].map((to, index) =>
        graph[path[index]].imports.find((edge) => edge.path === to));
      if (edges.every(Boolean))
        cycles.set(path, edges.some((edge) => edge.kind === "type") ? "Type dependency cycle" : "Dependency cycle");
    }
    const labels = new Set();
    for (const problem of analyzeDependencies(graph).problems) {
      const [label, chain] = problem.split(": ");
      assert.equal(cycles.get(chain.replaceAll(" -> ", "")), label, `${code} ${problem}`);
      labels.add(label);
    }
    assert.deepEqual(labels, new Set(cycles.values()), String(code));
  }
});

test("cycle checks handle deep chains, missing targets and separate components", () => {
  const graph = {};
  for (let i = 0; i < 30000; i++)
    graph["m" + i] = { imports: [{ path: "m" + (i + 1), kind: "import-statement" }] };
  graph.m30000 = { imports: [{ path: "external", external: true }] };
  const chain = analyzeDependencies(graph, ["m30000"]);
  assert.equal(chain.problems.size, 0);
  assert.equal(chain.runtime.size, 30000);
  assert.equal(chain.runtime.get("m0"), "m1");

  graph.m30000.imports.push({ path: "m29999", kind: "type" });
  graph.a = { imports: [{ path: "a" }, { path: "missing" }] };
  graph.b = { imports: [{ path: "b" }] };
  assert.deepEqual(analyzeDependencies(graph).problems, new Set([
    "Type dependency cycle: m29999 -> m30000 -> m29999",
    "Dependency cycle: a -> a",
    "Dependency cycle: b -> b",
    "Missing dependency input: a -> missing",
  ]));
});

test("one stable import path per caller prefers execution over shorter type shortcuts", () => {
  const graph = {
    entry: { imports: [{ path: "owner", kind: "type" }, { path: "z" }, { path: "a" }] },
    z: { imports: [{ path: "owner" }] },
    a: { imports: [{ path: "second" }] },
    b: { imports: [{ path: "owner" }] },
    peer: { imports: [{ path: "z" }, { path: "b" }] },
    owner: { imports: [] },
    second: { imports: [] },
    contract: { imports: [{ path: "entry", kind: "type" }] },
    indirect: { imports: [{ path: "contract" }] },
    unrelated: { imports: [{ path: "owner", external: true }] },
  };
  const result = analyzeDependencies(graph, ["second", "owner", "owner"]);
  assert.deepEqual(result.changed, ["owner", "second"]);
  assert.deepEqual(Object.fromEntries(result.runtime), { a: "second", z: "owner", b: "owner", peer: "b", entry: "z" });
  assert.deepEqual(Object.fromEntries(result.typeOnly), { contract: "entry", indirect: "contract" });
  const reversed = Object.fromEntries(Object.entries(graph).reverse());
  assert.deepEqual(analyzeDependencies(reversed, ["owner", "second"]), result);
});
