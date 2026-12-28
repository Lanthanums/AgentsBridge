import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { contentSha256 } from "../src/bridge/content-digest.mjs";
import { publishFile, snapshotOutput } from "../src/bridge/file-publication.mjs";
import { desktopRequests } from "../src/desktop/request-contract.mjs";
import { ensureGeneratedDirectory } from "./generated-directory.mjs";
import { writeFixtureEvents } from "./fixture-events.mjs";
import { requireVerificationName } from "./verification-run.mjs";

/** @param {string} id */
function pagingIdentity(id) {
  const match = /^history-([0-9]+)$/.exec(id);
  if (!match) throw new Error("Expected a paging fixture collaboration");
  return { title: `History ${match[1]}`, task: `task-${match[1]}` };
}

/**
 * @typedef {{id?: string, from?: string, to?: string, internal?: boolean,
 *   full_ref?: ReturnType<typeof pagingReference>["reference"]}} MessageFields
 * @param {string} body @param {MessageFields} [fields]
 */
function messageData(body, fields) {
  return { from: "codex", to: "kimi", type: "result", body, ...fields };
}

// The task belongs to this seeded collaboration. Its recording agent
// stays the same even when the scenario reverses the displayed direction.
/** @param {import("./desktop-qa-target.mjs").FixtureDaemon["engine"]} engine @param {string} id */
export function pagingMessages(engine, id) {
  const { task } = pagingIdentity(id);
  const round = engine.get(id);
  if (round.id !== id) throw new Error("Unexpected paging collaboration");
  return {
    id,
    /** @param {string} body @param {MessageFields} [fields] */
    record(body, fields) {
      return engine.record(round, "message.sent", messageData(body, fields), { agent: "codex", task_id: task });
    },
  };
}

// IPC acknowledgement does not imply that a picker or draft has rendered.
/** @param {import("playwright").Page} page @param {string} id */
export function requestCollaborationSelection(page, id) {
  return page.evaluate(({ method, id }) => window.bridge.request(method, { id }), {
    method: desktopRequests.selected, id,
  });
}

// A change event updates the select before React commits the requested
// snapshot. Both the current option and title must agree in the same read.
/** @param {import("playwright").Page} page @param {string} id @param {number} [timeout] */
export function waitForPagingSelection(page, id, timeout) {
  const { title } = pagingIdentity(id);
  return page.locator(
    `select[aria-label="选择合作"][title^="${title} ·"]:has(option:checked[value="${id}"])`,
  ).waitFor({ timeout });
}

/** @param {import("playwright").Page} page @param {string} id @param {number} [timeout] */
export async function selectPagingHistory(page, id, timeout) {
  await page.getByLabel("选择合作").selectOption(id);
  await waitForPagingSelection(page, id, timeout);
}

/** @param {string} path */
function requireVacant(path) {
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("Paging fixture already exists: " + path);
}

// The bridge under test supplies the actual reference. Only alter a file
// created here, and stop if the directory, file or bytes have since changed.
/**
 * @param {ReturnType<typeof ensureGeneratedDirectory>} store
 * @param {Pick<import("./desktop-qa-target.mjs").FixtureDaemon["journal"], "blob">} journal
 * @param {string} text
 */
function pagingReference(store, journal, text) {
  const bytes = Buffer.from(text);
  const digest = contentSha256(bytes);
  const path = join(store.path, digest + ".txt");
  const { assertCurrent: checkOutput } = store;
  /** @type {import("../src/bridge/file-publication.mjs").PublicationCheck} */
  let checkFile = () => { requireVacant(path); };

  /** @returns {undefined} */
  function checkVersion() {
    checkOutput();
    checkFile();
  }

  function restore() {
    checkVersion();
    const ref = journal.blob(text);
    checkOutput();
    if (ref.path !== path || ref.sha256 !== digest || ref.bytes !== bytes.length)
      throw new Error("Invalid paging reference");
    const current = snapshotOutput(path);
    if (!current.bytes?.equals(bytes)) throw new Error("Invalid paging reference contents");
    checkFile = current.assertCurrent;
    return ref;
  }

  return {
    reference: restore(),
    restore,
    /** @param {string} changed */
    damage(changed) {
      if (changed === text || Buffer.byteLength(changed) !== bytes.length)
        throw new Error("Expected different paging content of equal length");
      checkFile = publishFile(path, changed, undefined, { checkOutput, beforeReplace: checkVersion });
    },
    remove() {
      checkVersion();
      unlinkSync(path);
    },
  };
}

// These are journal rows for a real fixture daemon. The selected target
// owns each event envelope, including the IDs used by subsequent reviews.
/**
 * @param {string} directory
 * @param {import("./desktop-qa-target.mjs").FixtureEvent} createEvent
 */
export function seedPagingHistory(directory, createEvent) {
  const { path: home, assertCurrent: checkHome } = ensureGeneratedDirectory(
    dirname(directory), basename(directory), { create: false },
  );
  /** @type {Map<string, import("../src/bridge/file-publication.mjs").PublicationCheck>} */
  const versions = new Map();

  // Repeated delivery is intentional. The next version must replace exactly
  // the previous one, without changing bytes held by a hard-linked reader.
  /** @param {string} name @param {string | Buffer} contents */
  function writeDelivery(name, contents) {
    requireVerificationName(name);
    const path = join(home, name);
    const previous = versions.get(path);
    const current = publishFile(path, contents, undefined, {
      checkOutput: checkHome,
      beforeReplace() {
        checkHome();
        if (previous) previous();
        else requireVacant(path);
      },
    });
    current();
    versions.set(path, current);
    return path;
  }

  // Drafts can refer to a missing directory first and discover the CLI
  // later. Give each directory its own distinct installation step.
  /** @param {string} path */
  function createDraftWorkspace(path) {
    if (dirname(path) !== home) throw new Error("Invalid draft workspace");
    requireVerificationName(basename(path));
    checkHome();
    mkdirSync(path);
    const workspace = ensureGeneratedDirectory(home, path, { create: false });
    return {
      enableDsh() {
        const name = "workspace-dsh.mjs";
        workspace.assertCurrent();
        writeFileSync(join(workspace.path, name), "", { flag: "wx" });
        return "./" + name;
      },
    };
  }

  const { historical, accepted, events } = pagingEvents(home, createEvent, writeDelivery);
  writeFixtureEvents({ path: home, verify: checkHome }, events, "events.jsonl");
  const store = ensureGeneratedDirectory(home, "blobs");
  return {
    historical, accepted, writeDelivery, createDraftWorkspace,
    reference: pagingReference.bind(undefined, store),
  };
}

/**
 * @param {string} home
 * @param {import("./desktop-qa-target.mjs").FixtureEvent} createEvent
 * @param {(name: string, contents: Buffer) => string} writeDelivery
 */
function pagingEvents(home, createEvent, writeDelivery) {
  /** @type {ReturnType<typeof createEvent>[]} */
  const events = [];
  /**
   * @param {string} id @param {string} type @param {Record<string, unknown>} data
   * @param {string | null} [task_id] @param {string | null} [agent]
   */
  function put(id, type, data, task_id = null, agent = null) {
    const seq = events.length + 1;
    const event = createEvent({
      seq, id: `page-${seq}`, project_id: "p", collab_id: id, epoch: 1,
      type, data, task_id, agent,
    });
    events.push(event);
    return event.id;
  }
  /**
   * @param {string} id @param {string} task @param {string} name
   * @param {string} contents @param {string} summary
   */
  function deliver(id, task, name, contents, summary) {
    const bytes = Buffer.from(contents);
    const path = writeDelivery(name, bytes);
    const eventId = put(id, "artifact.delivered", {
      path, sha256: contentSha256(bytes), bytes: bytes.length, summary, shared: true,
    }, task, "codex");
    return { id: eventId, name, path };
  }
  let historical, accepted;
  const rounds = 40;
  for (let n = 0; n < rounds; n++) {
    const latest = n === rounds - 1;
    const id = `history-${n}`;
    const { title, task } = pagingIdentity(id);
    put(id, "collaboration.started", {
      cwd: home,
      title,
      goal: "Paged UI verification",
      reviewer: "user",
      budget: {
        max_rounds: 20,
        max_hops: 40,
        max_tokens: 300000,
        max_cost_usd: 10,
      },
    });
    for (const agent of ["codex", "dsh", "kimi", "cursor"])
      put(id, "participant.joined", { agent });
    put(
      id,
      "task.queued",
      {
        collab_id: id,
        from: "user",
        to: "codex",
        message_type: "request",
        body: "history",
        write_scope: [],
      },
      task,
    );
    put(id, "task.completed", { summary: "done" }, task, "codex");
    if (n === 32) {
      put(id, "usage.recorded", { tokens: null, cost_usd: null }, task, "codex");
      put(id, "usage.recorded", { tokens: 0, cost_usd: null }, task, "codex");
    }
    if (n === 33)
      put(
        id,
        "agent.progress",
        { text: "Fixture previous progress", self_reported: true },
        task,
        "codex",
      );
    if (n === 35)
      put(id, "process.cleanup_failed", { error: "Fixture cleanup needs attention" });
    if (n === 36)
      put(id, "result.notification_failed", { reply_to: task, error: "Fixture notification needs attention" });
    if (n === 34) {
      accepted = deliver(id, task, "review-accepted.txt",
        "accepted through the collaboration review", "Accepted version");
      put(id, "review.requested", { summary: "Check this version", reviewer: "user" });
      put(id, "review.recorded", { accept: true, artifact_ids: [accepted.id] });
    }
    if (latest) {
      historical = deliver(id, task, "history-file.txt", "historical artifact", "Historical file");
      put(
        id,
        "command.started",
        { command: "Legacy default tool", started_at: new Date(Date.now() - 600_000).toISOString() },
        task,
        "codex",
      );
      const commands = 105;
      for (let i = 0; i < commands; i++) {
        const running = i === commands - 1;
        put(
          id,
          running ? "command.updated" : "command.completed",
          {
            id: running ? "tool" : `fixture-command-${i}`,
            command: `Fixture command ${String(i).padStart(3, "0")}`,
            ...(running ? { started_at: new Date().toISOString() } : {}),
            exit_code: 0,
          },
          task,
          "codex",
        );
      }
      put(id, "command.updated", { id: "tool", native_status: "in_progress" }, task, "codex");
    }
    for (let i = 0; i < (latest ? 260 : 2); i++)
      put(
        id,
        "message.sent",
        messageData(`History item ${String(i).padStart(4, "0")}`),
        task,
        "codex",
      );
    if (n === 37) {
      put(id, "review.requested", { summary: "Check the output", reviewer: "user" });
      put(id, "review.recorded", { accept: false, feedback: "Fixture review requests a revised output" });
      put(id, "collaboration.state", { state: "needs_work" });
    } else if (n !== 33) {
      put(id, "collaboration.state", { state: "done" });
    }
  }
  if (!historical || !accepted) throw new Error("Missing paging fixture delivery");
  return { historical, accepted, events };
}

/** @param {import("./desktop-qa-target.mjs").FixtureEvent} createEvent @param {string} projectRoot */
export function historicalEvents(createEvent, projectRoot) {
  const path = join(projectRoot, "README.md");
  const sha256 = contentSha256(readFileSync(path));
  /** @type {ReturnType<typeof createEvent>[]} */
  const events = [];
  /** @param {string} type @param {Record<string, unknown>} data */
  function emit(type, data) {
    const seq = events.length + 1;
    events.push(createEvent({ type, data, seq, id: "archived-" + seq,
      collab_id: "archived", epoch: Number.MAX_SAFE_INTEGER + 1, project_id: "old" }));
  }
  emit("collaboration.started", { goal: "超大历史版本", title: "旧合作", cwd: projectRoot });
  emit("participant.joined", { agent: "codex" });
  while (events.length < 8) emit("decision.recorded", { text: "历史" });
  emit("collaboration.stopped", { reason: "user" });
  emit("processes.terminated", { verified: true, failures: [] });
  emit("handoff.generated", { path, sha256, summary: "核对历史交接" });
  return events;
}
