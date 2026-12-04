import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Journal } from "../src/bridge/journal.mjs";
import { historyPageSizes, maxCollaborationPageSize } from "../src/bridge/history-paging.mjs";
import { Engine } from "../src/bridge/engine.mjs";
import { containsPath } from "../src/bridge/path-containment.mjs";
import { dataHome } from "../src/bridge/paths.mjs";
import { projectRoot } from "../src/bridge/discover.mjs";

function hashPrefix(fd, bytes, destination) {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(1024 * 1024);
  for (let position = 0; position < bytes; ) {
    const size = readSync(
      fd,
      buffer,
      0,
      Math.min(buffer.length, bytes - position),
      position,
    );
    if (!size) throw new Error("SOURCE_TRUNCATED_DURING_BENCHMARK");
    const chunk = buffer.subarray(0, size);
    hash.update(chunk);
    if (destination !== undefined) writeFileSync(destination, chunk);
    position += size;
  }
  return hash.digest("hex");
}

async function measureSnapshot(root) {
  global.gc?.();
  const before = process.memoryUsage();
  let at = performance.now();
  const journal = new Journal(root);
  const migrationMs = Math.round(performance.now() - at);
  const sourceSequence = journal.lastSeq;
  let engine;
  let stats;
  try {
    engine = new Engine(journal, {
      workers: () => [],
      factory: () => {
        throw new Error("UNEXPECTED_BENCHMARK_ADAPTER");
      },
    });
    const index = journal.collaborations({ limit: maxCollaborationPageSize });
    let messages = 0;
    let pages = 0;
    let tasksChecked = 0;
    for (const c of index.items) {
      const collaboration = engine.get(c.id);
      for (const task of Object.values(collaboration.tasks)) {
        if (engine.check(task.id) !== task) throw new Error("TASK_LOOKUP_MISMATCH");
        tasksChecked++;
      }
      let cursor;
      do {
        const page = journal.history({ collab_id: c.id, before: cursor });
        if (page.events.length > historyPageSizes.messages) throw new Error("UNBOUNDED_PAGE");
        messages += page.events.length;
        pages++;
        cursor = page.has_older ? page.oldest : null;
      } while (cursor);
    }
    const sampled = process.memoryUsage();
    global.gc?.();
    const steady = process.memoryUsage();
    stats = {
      events: sourceSequence,
      collaborations: index.items.length,
      messages,
      pages,
      tasks_checked: tasksChecked,
      max_page: historyPageSizes.messages,
      cached_collaborations: engine.collabs.size,
      migration_ms: migrationMs,
      rss_delta_mib: +((sampled.rss - before.rss) / 1048576).toFixed(1),
      post_gc_heap_delta_mib: +(
        (steady.heapUsed - before.heapUsed) /
        1048576
      ).toFixed(1),
    };
  } finally {
    try {
      await engine?.destroy({ preserve: true });
    } finally {
      journal.close();
    }
  }
  const recoverySequence = journal.lastSeq;
  at = performance.now();
  const reopened = new Journal(root);
  try {
    if (reopened.lastSeq !== recoverySequence)
      throw new Error("REOPEN_SEQUENCE_CHANGED");
    return {
      ...stats,
      recovery_events: recoverySequence - sourceSequence,
      warm_open_ms: Math.round(performance.now() - at),
      no_resident_raw_log_arrays:
        reopened.records === undefined && reopened.ids === undefined,
    };
  } finally {
    reopened.close();
  }
}

export async function verifyHistoryMemory(source, { keepCopy = false } = {}) {
  const privateDir = join(projectRoot, "private");
  mkdirSync(privateDir, { recursive: true });
  const parent = realpathSync(privateDir);
  const root = mkdtempSync(join(parent, "history-qa-"));
  const scratchIdentity = statSync(root, { bigint: true });
  try {
    const fd = openSync(source, "r");
    try {
      const original = fstatSync(fd);
      const copy = openSync(join(root, "events.jsonl"), "wx");
      let digest;
      try {
        digest = hashPrefix(fd, original.size, copy);
      } finally {
        closeSync(copy);
      }

      const stats = await measureSnapshot(root);
      if (hashPrefix(fd, original.size) !== digest)
        throw new Error("SOURCE_PREFIX_CHANGED_DURING_BENCHMARK");
      const current = statSync(source);
      if (
        current.ino !== original.ino ||
        current.dev !== original.dev ||
        current.size < original.size
      )
        throw new Error("SOURCE_REPLACED_DURING_BENCHMARK");
      return {
        ok: true,
        source_bytes: original.size,
        ...stats,
        source_prefix_unchanged: true,
        source_unchanged: current.size === original.size,
        source_appended_bytes: current.size - original.size,
        private_test_copy: keepCopy ? root : null,
      };
    } finally {
      closeSync(fd);
    }
  } finally {
    if (!keepCopy) {
      const target = realpathSync(root);
      if (target !== root || target === parent || !containsPath(parent, target))
        throw new Error("INVALID_BENCHMARK_CLEANUP_PATH");
      const identity = statSync(target, { bigint: true });
      if (
        identity.dev !== scratchIdentity.dev ||
        identity.ino !== scratchIdentity.ino
      )
        throw new Error("INVALID_BENCHMARK_CLEANUP_PATH");
      rmSync(target, { recursive: true, force: true });
    }
  }
}

const scriptPath = process.argv[1];
if (
  scriptPath &&
  existsSync(scriptPath) &&
  import.meta.url === pathToFileURL(realpathSync(scriptPath)).href
) {
  const report = await verifyHistoryMemory(join(dataHome, "events.jsonl"), {
    keepCopy: process.argv.includes("--keep-copy"),
  });
  const output = join(projectRoot, "outputs");
  mkdirSync(output, { recursive: true });
  writeFileSync(
    join(output, "history-paging-memory-latest.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report, null, 2));
}
