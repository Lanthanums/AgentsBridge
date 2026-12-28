import { cursorTurnArgs } from "../src/bridge/adapters/cursor-turn.mjs";

// Managed ACP evidence does not establish print-mode resume semantics.
/** @param {import("./cli-probe-run.mjs").ProbeKind} kind */
export function oneShotUnavailable(kind) {
  return kind === "antigravity"
    ? "UNVERIFIED_ONE_SHOT: antigravity requires same-version print resume evidence. Managed ACP remains available."
    : undefined;
}

/**
 * @param {import("./cli-probe-run.mjs").ProbeKind} kind @param {string} task
 * @param {{sessionId?: string | null, benchmark?: boolean, codexConfig?: readonly string[]}} [options]
 */
export function oneShotArgs(kind, task, { sessionId, benchmark = false, codexConfig = [] } = {}) {
  const unsupported = oneShotUnavailable(kind);
  if (unsupported) throw new Error(unsupported);
  if (kind === "codex") return [
    "exec", ...(sessionId ? ["resume", sessionId] : []),
    "--json", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check",
    ...codexConfig, task,
  ];
  if (kind === "dsh")
    return ["headless", "--json", ...(sessionId ? ["--session-id", sessionId] : []), task];

  if (kind === "cursor")
    return cursorTurnArgs(task, { sessionId, profile: benchmark ? "benchmark" : "probe" });

  // The benchmark measures the historical print-mode invocation with the
  // session flag last. Its default comparison covers Codex, DSH and Kimi.
  if (kind === "kimi") {
    const print = ["-p", task, "--output-format", "stream-json"];
    const resume = sessionId ? ["--session", sessionId] : [];
    return benchmark ? [...print, ...resume] : [...resume, ...print];
  }
  if (kind === "claude") return [
    "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--permission-mode", "bypassPermissions", task,
  ];
  throw new Error("UNSUPPORTED_PRINT_MODE");
}
