import { parseArgs } from "node:util";
import { workerKinds } from "../src/bridge/agents.mjs";

// Probe-only installations can differ from registered mesh workers. Keep
// selection order local to each suite and reject ambiguous paid invocations.
/**
 * @template {string} Kind
 * @typedef {{defaults?: readonly NoInfer<Kind>[], allowFocus?: boolean, allowLive?: boolean}} Suite
 */
/**
 * @template {string} Kind
 * @typedef {{selected: readonly [Kind, ...Kind[]], focus: Kind | undefined, live: boolean}} Selection
 */
/** @typedef {import("../src/bridge/agents.mjs").WorkerKind} WorkerKind */
/**
 * @overload
 * @param {Suite<WorkerKind> & {allowed?: never}} suite
 * @param {string[]} [args]
 * @returns {Selection<WorkerKind>}
 */
/**
 * @template {string} Kind
 * @overload
 * @param {Suite<Kind> & {allowed: readonly Kind[]}} suite
 * @param {string[]} [args]
 * @returns {Selection<Kind>}
 */
/** @param {Suite<string> & {allowed?: readonly string[]}} suite @param {string[]} [args] */
export function verificationOptions({
  allowed = workerKinds,
  defaults = allowed,
  allowFocus = false,
  allowLive = false,
}, args = process.argv.slice(2)) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      agents: { type: "string" },
      ...(allowFocus && { focus: { type: "string" } }),
      ...(allowLive && { live: { type: "boolean" } }),
    },
  });
  const options = tokens.filter((token) => token.kind === "option").map(({ name }) => name);
  if (new Set(options).size !== options.length) throw new Error("Duplicate verification option");
  const selected = values.agents?.split(",") ?? [...defaults];
  if (!selected.length || !selected.every((agent) => allowed.includes(agent)) || new Set(selected).size !== selected.length)
    throw new Error("Expected distinct supported agents");
  if (values.focus !== undefined && (typeof values.focus !== "string" || !selected.includes(values.focus)))
    throw new Error("Expected focus to be a selected agent");
  return { selected: Object.freeze(selected), focus: values.focus, live: values.live === true };
}
