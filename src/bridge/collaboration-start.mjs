import { hasProjectId, unclassifiedProject } from "./collaboration-events.mjs";
import { requestReceipt } from "./request-receipt.mjs";
import { createHash, randomUUID } from "node:crypto";
import { isContentIdentity } from "./artifact-events.mjs";
import { isJsonObject } from "./json-object.mjs";
import { readUntilAborted } from "./abortable-read.mjs";
import { isParticipant, isWorkerKind, normalizeExecution } from "./agents.mjs";
import { assertWorkspace, pinWorkspace } from "./workspace.mjs";
import { resolveBudget } from "./budget.mjs";
import { canDispatchEpoch, collaborationStarted, isTerminalCollaboration, processCleanupUnverified } from "./completion.mjs";

/**
 * @typedef {import("../projection").ProjectedCollaboration} Collaboration
 * @typedef {import("../projection").WorkspaceCollaboration} Workspace
 * @typedef {import("../projection").ContentIdentity} ContentIdentity
 * @typedef {import("./event-envelope.mjs").JournalEvent} JournalEvent
 * @typedef {{id: string, cwd?: string, title?: string}} Project
 * @typedef {{handoff: NonNullable<Workspace["upstream"]>, assertCurrent(): void}} Inheritance
 * @typedef {{
 *   cwd: string, goal: string, request_id?: string, project_id?: string | null, title?: string | null,
 *   participants?: readonly string[], upstream?: string | null, upstream_sha256?: string, reviewer?: string,
 *   execution?: Record<string, import("./agents.mjs").ExecutionSelection>,
 *   coordinator?: string | null, budget?: Partial<import("./budget.mjs").Budget>,
 *   budget_profile?: keyof typeof import("./budget.mjs").budgetProfiles
 * }} CreateRequest
 * @typedef {ReturnType<typeof prepareDraft>} Draft
 */

export const projectRegistered = "project.registered";

/** @param {CreateRequest} request */
function prepareDraft({
  cwd: input, goal, title, project_id, request_id, participants = [], upstream, upstream_sha256, reviewer = "user",
  execution = {}, coordinator, budget = {}, budget_profile,
}) {
  const { cwd, assertCurrent: checkWorkspace } = pinWorkspace(input);
  if (coordinator != null && !isWorkerKind(coordinator))
    throw new Error("INVALID_COORDINATOR");
  if (!isJsonObject(execution))
    throw new Error("INVALID_EXECUTION_MAP");
  const selections = Object.fromEntries(
    Object.entries(execution).map(([agent, options]) => {
      if (!isWorkerKind(agent)) throw new Error("UNKNOWN_AGENT");
      return [agent, normalizeExecution(options)];
    }),
  );
  if (typeof goal !== "string" || !goal.trim()) throw new Error("Self-contained goal required");
  if (project_id != null && typeof project_id !== "string") throw new Error("INVALID_PROJECT_ID");
  if (title != null && typeof title !== "string") throw new Error("INVALID_TITLE");
  if (upstream != null && typeof upstream !== "string") throw new Error("INVALID_UPSTREAM");
  if (upstream_sha256 !== undefined && (!upstream || typeof upstream_sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(upstream_sha256))) throw new Error("INVALID_UPSTREAM_DIGEST");
  const limits = resolveBudget(budget_profile, budget);
  if (!Array.isArray(participants)) throw new Error("Unknown participant");
  // Snapshot before validation so reentrant observers cannot replace a
  // selected participant and sparse entries cannot skip the check.
  const selected = [...participants];
  if (!selected.every(isParticipant)) throw new Error("Unknown participant");
  if (reviewer !== "user" && !isWorkerKind(reviewer))
    throw new Error("Unknown reviewer");
  if (!hasProjectId(project_id)) project_id = `project-${createHash("sha256")
    .update(process.platform === "win32" ? cwd.toLowerCase() : cwd)
    .digest("hex")
    .slice(0, 16)}`;
  const details = {
    cwd, title: title || goal.slice(0, 50), goal, reviewer,
    execution: selections, coordinator, budget: limits,
  };
  const receipt = requestReceipt(collaborationStarted, request_id, {
    ...details, project_id, participants: selected, upstream: upstream || null,
    coordinator: coordinator ?? null, ...(upstream_sha256 && { upstream_sha256 }),
  });
  return { project_id, upstream, upstream_sha256, participants: selected, details, checkWorkspace, receipt };
}

export class CollaborationStart {
  #host;
  /** @type {Map<JournalEvent["project_id"], Project>} */
  #projects = new Map();
  /** @type {Set<string>} */
  #registering = new Set();
  #starting = 0;
  #reads = new AbortController();

  /**
   * @param {{
   *   closed(): boolean,
   *   find(id: string): JournalEvent | undefined,
   *   cleaning(id: string): boolean,
   *   get(id: string): Collaboration,
   *   record(owner: {id: string | null, project_id: string, epoch: number},
   *     type: typeof projectRegistered | typeof collaborationStarted, data: Record<string, unknown>,
   *     options?: {id?: string}): void,
   *   join(collaboration: Collaboration, agent: string): void,
   *   launch(collaboration: Workspace): void,
   *   readHandoff(identity: ContentIdentity, signal: AbortSignal): Promise<Inheritance>
   * }} host
   */
  constructor(host) {
    this.#host = host;
  }

  /** @param {JournalEvent} event */
  restoreProject(event) {
    // Legacy registrations could disagree with their envelope. Never infer
    // a workspace or merge an empty historical key with a new registration.
    if (!hasProjectId(event.project_id)) {
      this.#projects.set(null, { id: "", title: unclassifiedProject });
      return;
    }
    this.#projects.set(event.project_id, /** @type {Project} */ (event.data));
  }

  projects() {
    return structuredClone([...this.#projects.values()]);
  }

  get starting() {
    return this.#starting > 0;
  }

  cancelReads() {
    this.#reads.abort(new Error("BRIDGE_RELOADING"));
  }

  /** @param {CreateRequest} request */
  create(request) {
    if (this.#host.closed()) throw new Error("BRIDGE_RELOADING");
    const draft = prepareDraft(request);
    const previous = this.#recover(draft);
    if (previous) return previous;
    if (!draft.upstream) return this.#publish(draft);
    this.#projectFor(draft);
    return this.#continue(draft.upstream, draft);
  }

  /** @param {Draft} draft */
  #recover({ receipt, participants }) {
    const saved = receipt?.previous(this.#host);
    if (!saved?.collab_id) return;
    const current = this.#host.get(saved.collab_id);
    assertWorkspace(current);
    // A crash may have interrupted the initial joins. Existing or departed
    // participants stay untouched. Never relaunch or reopen a terminal round.
    for (const agent of participants) {
      if (this.#host.closed() || current.epoch !== saved.epoch || isTerminalCollaboration(current.state)) break;
      if (!Object.hasOwn(current.participants, agent)) this.#host.join(current, agent);
    }
    return current;
  }

  /** @param {Draft} draft */
  #projectFor({ project_id, details: { cwd } }) {
    const existing = this.#projects.get(project_id);
    if (existing?.cwd != null && existing.cwd !== cwd)
      throw new Error("PROJECT_WORKSPACE_MISMATCH");
    if (this.#registering.has(project_id)) throw new Error("PROJECT_REGISTRATION_IN_PROGRESS");
    return existing;
  }

  /** @param {string} id */
  #upstreamSource(id) {
    const source = this.#host.get(id);
    if (!isTerminalCollaboration(source.state) || !source.handoff)
      throw new Error("Upstream must be terminal with handoff");
    if (processCleanupUnverified(source) ||
        (source.processes?.verified !== true && this.#host.cleaning(source.id)))
      throw new Error("STOP_CLEANUP_PENDING");
    // Hold the publication that was selected before any asynchronous reads.
    return { epoch: source.epoch, state: source.state, handoff: { ...source.handoff } };
  }

  /** @param {string} id @param {Draft} draft */
  async #continue(id, draft) {
    const { epoch, state, handoff } = this.#upstreamSource(id);
    if (!isContentIdentity(handoff)) throw new Error("HANDOFF_HASH_MISMATCH");
    const { path, sha256 } = handoff;
    if (!canDispatchEpoch(epoch) && !draft.upstream_sha256) throw new Error("HANDOFF_PREVIEW_REQUIRED");
    if (draft.upstream_sha256 && draft.upstream_sha256 !== sha256) throw new Error("UPSTREAM_HANDOFF_CHANGED");
    const snapshot = await readUntilAborted(this.#reads.signal, (signal) =>
      this.#host.readHandoff({ path, sha256 }, signal));
    const assertCurrent = () => {
      const current = this.#upstreamSource(id);
      if (current.epoch !== epoch || current.state !== state || current.handoff.event_id !== handoff.event_id ||
          current.handoff.path !== handoff.path || current.handoff.sha256 !== handoff.sha256)
        throw new Error("UPSTREAM_HANDOFF_CHANGED");
      snapshot.assertCurrent();
    };
    return this.#recover(draft) ?? this.#publish(draft, { handoff: snapshot.handoff, assertCurrent });
  }

  /** @param {Draft} draft @param {Inheritance} [upstream] */
  #publish(draft, upstream) {
    if (this.#host.closed()) throw new Error("BRIDGE_RELOADING");
    const { project_id, participants, details } = draft;
    const existing = this.#projectFor(draft);
    const assertCurrent = () => {
      draft.checkWorkspace();
      upstream?.assertCurrent();
    };
    if (upstream) assertCurrent();
    const c = { id: randomUUID(), epoch: 1, project_id };
    /** @param {Collaboration} current */
    const canInitialize = (current) => !this.#host.closed() && current.epoch === c.epoch && !isTerminalCollaboration(current.state);
    let current;
    this.#starting++;
    try {
      if (!existing) {
        const { cwd } = details;
        const p = { id: project_id, cwd, title: cwd.split(/[\\/]/).pop() };
        this.#registering.add(project_id);
        try {
          this.#host.record({ project_id, id: null, epoch: 0 }, projectRegistered, p);
        } finally {
          this.#registering.delete(project_id);
        }
        if (this.#host.closed()) throw new Error("BRIDGE_RELOADING");
        assertCurrent();
      }
      const { receipt } = draft;
      if (!existing && receipt) {
        const previous = this.#recover(draft);
        if (previous) return previous;
      }
      this.#host.record(c, collaborationStarted, {
        ...details, upstream: upstream?.handoff ?? null, ...receipt?.fields,
      }, receipt && { id: receipt.id });
      current = this.#host.get(c.id);
      for (const agent of participants) {
        if (!canInitialize(current)) break;
        this.#host.join(current, agent);
        current = this.#host.get(c.id);
      }
    } finally {
      this.#starting--;
    }
    assertWorkspace(current);
    if (canInitialize(current)) this.#host.launch(current);
    return current;
  }
}
