import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { discover } from "../src/bridge/discover.mjs";
import { launch, killTree } from "../src/bridge/process.mjs";
import { cliProbeOutput as dir, cliProbeWorkspace as cwd } from "./cli-probe-paths.mjs";
mkdirSync(dir, { recursive: true });
mkdirSync(cwd, { recursive: true });
const specs = discover({ cwd });
writeFileSync(join(dir, "discovery.json"), JSON.stringify(specs, null, 2));
const selected =
  process.argv
    .find((a) => a.startsWith("--agents="))
    ?.split("=")[1]
    .split(",") || Object.keys(specs);
const live = process.argv.includes("--live");

function writeRunReport(failure) {
  writeFileSync(
    join(dir, "probe-run.json"),
    JSON.stringify({ at: new Date().toISOString(), live, selected, failure }, null, 2),
  );
}

async function run(kind, label, args, timeout = 45000) {
  const started = performance.now();
  const events = [],
    stderr = [];
  let error, code, cleanupFailure;
  const child = launch(specs[kind], args, {
    cwd,
    onLine: (l) => {
      try {
        events.push({
          at_ms: Math.round(performance.now() - started),
          event: JSON.parse(l),
        });
      } catch {
        events.push({
          at_ms: Math.round(performance.now() - started),
          text: l,
        });
      }
    },
    onErrorLine: (l) => stderr.push(l),
  });
  let timer, onClose, onError;
  const completed = new Promise((resolve, reject) => {
    onClose = resolve;
    onError = reject;
    child.once("close", onClose);
    child.on("error", onError);
    child.stdin.on("error", onError);
    timer = setTimeout(() => reject(new Error("PROBE_TIMEOUT")), timeout);
    child.stdin.end(); // exec reads piped stdin in addition to its prompt; EOF is mandatory.
  });
  try {
    code = await completed;
  } catch (failure) {
    error = failure.message;
    try {
      await killTree(child);
    } catch (failure) {
      cleanupFailure = failure;
    }
    if (child.pid && (child.exitCode !== null || child.signalCode)) code = child.exitCode;
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  } finally {
    clearTimeout(timer);
    child.off("close", onClose);
    child.off("error", onError);
    child.stdin.off("error", onError);
  }
  const cleanup_error = cleanupFailure?.message;
  const result = {
    kind,
    label,
    args,
    code,
    error,
    cleanup_error,
    duration_ms: Math.round(performance.now() - started),
    events,
    stderr,
  };
  writeFileSync(
    join(dir, `${kind}-${label}.json`),
    JSON.stringify(result, null, 2),
  );
  writeFileSync(
    join(dir, `${kind}-${label}.jsonl`),
    events
      .filter((e) => e.event)
      .map((e) => JSON.stringify(e.event))
      .join("\n") + "\n",
  );
  console.log(
    JSON.stringify({
      kind,
      label,
      code,
      error,
      cleanup_error,
      duration_ms: result.duration_ms,
      types: [
        ...new Set(
          events
            .map((e) => e.event?.type || e.event?.method || e.event?.role)
            .filter(Boolean),
        ),
      ],
    }),
  );
  if (cleanupFailure) {
    writeRunReport({ kind, label, error, cleanup_error });
    throw cleanupFailure;
  }
  return result;
}
function idOf(k, r) {
  if (r.error || r.code !== 0) return;
  return r.events
    .map((x) => x.event)
    .filter(Boolean)
    .map((e) =>
      k === "codex" ? e.thread_id : k === "dsh" ? e.sessionId : e.session_id,
    )
    .find(Boolean);
}
for (const kind of selected) {
  if (!specs[kind]?.available) {
    console.log(JSON.stringify({ kind, status: "not_installed" }));
    continue;
  }
  await run(kind, "version", ["--version"], 15000);
  await run(
    kind,
    "help",
    kind === "dsh" ? ["headless", "--help"] : ["--help"],
    20000,
  );
  if (!live) continue;
  const prompt =
    "This is a bounded CLI capability probe. Do not delegate or use MCP. Remember code MESH_7319. Reply with exactly MESH_7319.";
  const make = (task, id) =>
    kind === "codex"
      ? [
          "exec",
          ...(id ? ["resume", id] : []),
          "--json",
          "--dangerously-bypass-approvals-and-sandbox",
          "--skip-git-repo-check",
          task,
        ]
      : kind === "dsh"
        ? ["headless", "--json", ...(id ? ["--session-id", id] : []), task]
        : kind === "kimi"
          ? [
              ...(id ? ["--session", id] : []),
              "-p",
              task,
              "--output-format",
              "stream-json",
            ]
          : kind === "cursor"
            ? [
                "-p",
                "--output-format",
                "stream-json",
                "--stream-partial-output",
                "--force",
                "--trust",
                ...(id ? [`--resume=${id}`] : []),
                task,
              ]
            : kind === "claude"
              ? [
                  "-p",
                  "--output-format",
                  "stream-json",
                  "--verbose",
                  "--include-partial-messages",
                  "--permission-mode",
                  "bypassPermissions",
                  task,
                ]
              : [
                  "-p",
                  task,
                  "--output-format",
                  "stream-json",
                  "--yolo",
                  ...(id ? ["-r", id] : []),
                ];
  const first = await run(kind, "fresh", make(prompt), 120000);
  const id = idOf(kind, first);
  if (id) {
    const resumed = await run(
      kind,
      "resume",
      make(
        "Do not delegate. What code did I ask you to remember? Reply only with that code.",
        id,
      ),
      120000,
    );
    const returned = idOf(kind, resumed);
    writeFileSync(
      join(dir, `${kind}-resume-check.json`),
      JSON.stringify(
        {
          expected: id,
          returned,
          match: returned === id,
          contextPreserved: resumed.events.some((x) =>
            JSON.stringify(x.event).includes("MESH_7319"),
          ),
        },
        null,
        2,
      ),
    );
  }
  await run(
    kind,
    "invalid-resume",
    make("Reply only BAD_RESUME_PROBE. Do not use tools.", randomUUID()),
    45000,
  );
}
writeRunReport();
