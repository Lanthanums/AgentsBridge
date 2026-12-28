import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { withAsyncCleanup, withSyncCleanup } from "../src/bridge/system-errors.mjs";
import { runWithReport, withProbeOutput } from "./verification-run.mjs";
import { ensureGeneratedDirectory } from "./generated-directory.mjs";
import { Journal } from "../src/bridge/journal.mjs";
import { readFilePrefix } from "../src/bridge/artifact-files.mjs";
import { isOwnedOutput } from "../src/bridge/file-publication.mjs";
import { historyPageSizes, isHistoryPage, maxCollaborationPageSize } from "../src/bridge/history-paging.mjs";
import { Engine } from "../src/bridge/engine.mjs";
import { isTaskId } from "../src/bridge/task-events.mjs";
import { createTemporaryDirectory } from "./temporary-directory.mjs";
import { dataHome } from "../src/bridge/paths.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";

/** @param {number} fd @param {number} bytes @param {number} [destination] */
function hashPrefix(fd, bytes, destination) {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(1024 * 1024);
  const complete = readFilePrefix(fd, bytes, buffer, chunk => {
    hash.update(chunk);
    if (destination !== undefined) writeFileSync(destination, chunk);
  });
  if (!complete) throw new Error("SOURCE_TRUNCATED_DURING_BENCHMARK");
  return hash.digest("hex");
}

// The benchmark walks the local journal to exhaustion. Every continuation
// needs a smaller exclusive boundary and each reported message must be new.
/**
 * @param {ReturnType<Journal["history"]>} page
 * @param {number | undefined} before @param {number} lastSeq
 */
function checkPage(page, before, lastSeq) {
  if (page.events.length > historyPageSizes.messages) throw new Error("UNBOUNDED_PAGE");
  if (!isHistoryPage(page, { before, cursor: lastSeq, limit: historyPageSizes.messages }) ||
      page.before === undefined || page.has_older === undefined ||
      (page.events.length && (page.oldest === undefined || page.newest === undefined)))
    throw new Error("INVALID_BENCHMARK_PAGE");
}

/** @param {Journal} journal @param {Engine} engine */
function sampleHistory(journal, engine) {
  const index = journal.collaborations({ limit: maxCollaborationPageSize });
  let messages = 0;
  let pages = 0;
  let tasksChecked = 0;
  for (const c of index.items) {
    const collaboration = engine.get(c.id);
    for (const task of Object.values(collaboration.tasks)) {
      if (!isTaskId(task.id) || engine.check(task.id) !== task) throw new Error("TASK_LOOKUP_MISMATCH");
      tasksChecked++;
    }
    let cursor;
    for (;;) {
      const page = journal.history({ collab_id: c.id, before: cursor });
      checkPage(page, cursor, journal.lastSeq);
      messages += page.events.length;
      pages++;
      if (!page.has_older) break;
      cursor = page.oldest;
    }
  }
  return {
    collaborations: index.items.length,
    messages,
    pages,
    tasks_checked: tasksChecked,
    max_page: historyPageSizes.messages,
    cached_collaborations: engine.cachedCollaborationIds().size,
  };
}

/** @param {string} home @param {(bytes?: number) => void} verifyCopy */
async function measureSnapshot(home, verifyCopy) {
  global.gc?.();
  verifyCopy();
  const before = process.memoryUsage();
  const at = performance.now();
  const journal = new Journal(home);
  const migrationMs = Math.round(performance.now() - at);
  const stats = await withAsyncCleanup(() => {
    const sourceSequence = journal.lastSeq;
    const engine = new Engine(journal, {
      workers: () => [],
      factory: () => {
        throw new Error("UNEXPECTED_BENCHMARK_ADAPTER");
      },
    });
    return withAsyncCleanup(() => {
      const counts = sampleHistory(journal, engine);
      const sampled = process.memoryUsage();
      global.gc?.();
      const steady = process.memoryUsage();
      return {
        events: sourceSequence,
        ...counts,
        migration_ms: migrationMs,
        rss_delta_mib: +((sampled.rss - before.rss) / 1048576).toFixed(1),
        post_gc_heap_delta_mib: +(
          (steady.heapUsed - before.heapUsed) /
          1048576
        ).toFixed(1),
      };
    }, () => engine.destroy({ preserve: true }));
  }, () => journal.close());

  const recoverySequence = journal.lastSeq;
  // Recovery can repair the tail and append interrupted task records.
  const bytes = journal.offset;
  verifyCopy(bytes);
  const warmStart = performance.now();
  const reopened = new Journal(home);
  const result = withSyncCleanup(() => {
    if (reopened.lastSeq !== recoverySequence)
      throw new Error("REOPEN_SEQUENCE_CHANGED");
    return {
      ...stats,
      recovery_events: recoverySequence - stats.events,
      warm_open_ms: Math.round(performance.now() - warmStart),
      no_resident_raw_log_arrays:
        (!("records" in reopened) || reopened.records === undefined) &&
        (!("ids" in reopened) || reopened.ids === undefined),
    };
  }, () => { reopened.close(); });
  return { bytes, stats: result };
}

/** @param {string} source @param {{keepCopy?: boolean}} [options] */
export async function verifyHistoryMemory(source, { keepCopy = false } = {}) {
  const privateDir = ensureGeneratedDirectory(projectRoot, "private");
  const scratch = createTemporaryDirectory("history-qa-", {
    parent: privateDir.path,
    invalidPath: "INVALID_BENCHMARK_CLEANUP_PATH",
  });
  return withAsyncCleanup(() => {
    const fd = openSync(source, "r");
    return withAsyncCleanup(async () => {
      // Keep file identity exact, even on filesystems with 64-bit inode numbers.
      const original = fstatSync(fd, { bigint: true });
      const size = Number(original.size);
      if (!Number.isSafeInteger(size)) throw new Error("SOURCE_TOO_LARGE_FOR_BENCHMARK");
      privateDir.assertCurrent();
      scratch.verify();
      const path = join(scratch.path, "events.jsonl");
      const copy = openSync(path, "wx");
      const { digest, opened } = withSyncCleanup(() => ({
        digest: hashPrefix(fd, size, copy),
        opened: fstatSync(copy, { bigint: true }),
      }), () => { closeSync(copy); });

      function verifyCopy(bytes = size) {
        privateDir.assertCurrent();
        scratch.verify();
        const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (!isOwnedOutput(current, opened, BigInt(bytes))) throw new Error("BENCHMARK_COPY_CHANGED");
      }

      const { bytes, stats } = await measureSnapshot(scratch.path, verifyCopy);
      if (hashPrefix(fd, size) !== digest)
        throw new Error("SOURCE_PREFIX_CHANGED_DURING_BENCHMARK");
      const current = statSync(source, { bigint: true });
      if (current.ino !== original.ino || current.dev !== original.dev || current.size < original.size)
        throw new Error("SOURCE_REPLACED_DURING_BENCHMARK");
      verifyCopy(bytes);
      return {
        ok: true,
        source_bytes: size,
        ...stats,
        source_prefix_unchanged: true,
        source_unchanged: current.size === original.size,
        source_appended_bytes: Number(current.size - original.size),
        private_test_copy: keepCopy ? scratch.path : null,
      };
    }, () => closeSync(fd));
  }, () => { if (!keepCopy) scratch.remove(); });
}

if (isDirectRun(import.meta)) {
  const path = join(projectRoot, "outputs/history-paging-memory-latest.json");
  const { values: { "keep-copy": keepCopy } } = parseArgs({ options: { "keep-copy": { type: "boolean" } } });
  const measure = () => verifyHistoryMemory(join(dataHome, "events.jsonl"), { keepCopy });
  const report = await withProbeOutput(projectRoot, path, writer => runWithReport(writer, { ok: false }, measure));
  console.log(JSON.stringify(report, null, 2));
}
