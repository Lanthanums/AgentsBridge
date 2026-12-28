import { EventEmitter } from "node:events";
import { CollaborationCache } from "./collaboration-cache.mjs";
import { CollaborationStart, projectRegistered } from "./collaboration-start.mjs";
import { availableWorkers, createAdapter } from "./adapters/index.mjs";
import { createTaskObserver, WorkerOutputError } from "./task-observer.mjs";
import { ActivityHistory, TaskActivity, activitySamplesRecorded, activityTick } from "./task-activity.mjs";
import { asError, errorMessage, isErrorInstance, observeRejection, observeSafely } from "./system-errors.mjs";
import { TaskOutcomes } from "./task-outcomes.mjs";
import {
  chooseCoordinator,
  coordinatorSelected,
  decisionRecorded,
  executionSelected,
} from "./collaboration-events.mjs";
import { messageEvents } from "./message-events.mjs";
import { participantEvents } from "./participant-events.mjs";
import { TerminalState } from "./terminal-state.mjs";
import { TaskWaiters } from "./task-waiters.mjs";
import { TaskScheduler } from "./task-scheduler.mjs";
import { assertAdmittedTask, createTaskAdmission } from "./task-admission.mjs";
import { assertWorkspace, workspaceDirectory } from "./workspace.mjs";
import { WorkerRuntime, workerLaunchOptions } from "./worker-runtime.mjs";
import { createDeliverables } from "./deliverables.mjs";
import { requestReceipt } from "./request-receipt.mjs";
import { ArtifactOperations } from "./artifact-operations.mjs";
import {
  artifactDelivered,
  artifactReviewed,
  deliveredFile,
  manifestPublished,
  pendingManifest,
  hasArtifactReview,
  latestArtifacts,
  sameArtifactVersion,
} from "./artifact-events.mjs";
import {
  defaultHardTimeoutMs,
  hardTimeouts,
  isParticipant,
  normalizeExecution,
} from "./agents.mjs";
import { schedulerDefaults } from "./config.mjs";
import { maxCollaborationPageSize } from "./history-paging.mjs";
import { lastCounter, pendingUsage, usageStarted } from "./attempt-usage.mjs";
import { BudgetRuntime } from "./budget-runtime.mjs";
import { reviewEvents } from "./review-events.mjs";
import { reviewerAssignment, taskPrompt } from "./planning.mjs";
import {
  canDispatchEpoch,
  canPublishTaskOutcome,
  collaborationStateChanged,
  collaborationStateFromEvent,
  captureCompletion,
  completionStatus,
  filesDelivered,
  handoffFailed,
  handoffGenerated,
  isTerminalCollaboration,
  needsTerminalRecovery,
  processCleanupFailed,
} from "./completion.mjs";
import {
  isTaskId,
  isTaskMessageType,
  taskById,
  taskCompletionReported,
  taskEndedByEvent,
  taskEvents,
  taskInFlight,
} from "./task-events.mjs";
/** @param {Pick<Resident, "id">} collaboration @param {string} agent */
const workerKey = (collaboration, agent) => `${collaboration.id}:${agent}`;
/** @param {PromiseSettledResult<void>[]} results */
const rejectionReasons = (results) => results
  .filter((result) => result.status === "rejected")
  .map((result) => asError(result.reason, "PROCESS_TREE_TERMINATION_UNCONFIRMED"));

/**
 * @typedef {import("./collaboration-cache.mjs").Resident} Resident
 * @typedef {{collab_id: string, summary?: string, epoch?: number,
 *   artifacts?: readonly import("../projection").ContentIdentity[]}} CompletionRequest
 * @typedef {{collab_id: string, epoch?: number, text: string}} ReportRequest
 * @typedef {{state: string, task_id: TaskId, reported: true}} TaskReport
 * @typedef {{state: string, review_id?: string}} ReviewReceipt
 * @typedef {import("../projection").ReviewDecision} ReviewDecision
 * @typedef {Omit<ReviewDecision, "artifact_ids"> & {collab_id: string, accept: boolean, epoch?: number}} ReviewRequest
 * @typedef {{state: string, settling?: boolean}} ReviewResult
 * @typedef {import("./agents.mjs").ParticipantKind} ParticipantKind
 * @typedef {import("../projection").TaskId} TaskId
 * @typedef {import("../projection").ScheduledTask} ScheduledTask
 * @typedef {Parameters<typeof createTaskObserver>[0]["record"]} RecordOutput
 * @typedef {{readonly task: ScheduledTask, readonly runtime: WorkerRuntime,
 *   turn: {activity: TaskActivity, observer: ReturnType<typeof createTaskObserver>} | null,
 *   retirement: Promise<void> | null, cleanupFailure: Error | null}} WorkerSlot
 * @typedef {Partial<import("./config.mjs").SchedulerSettings> & {
 *   hardMs?: Readonly<Partial<Record<ParticipantKind, number>>>,
 *   workers?: import("./task-admission.mjs").Dependencies["workers"],
 *   factory?: (agent: ParticipantKind, options: {cwd: string}) => import("./worker-runtime.mjs").WorkerAdapter,
 *   issueWorkerEndpoint?: import("./worker-runtime.mjs").IssueWorkerEndpoint,
 *   ui?: (c: Resident) => unknown, onBackgroundError?: (error: unknown) => unknown
 * }} EngineOptions
 * @typedef {import("./event-envelope.mjs").JournalEvent} JournalEvent
 * @typedef {import("./event-envelope.mjs").WrittenEvent} WrittenEvent
 * @typedef {import("./event-envelope.mjs").EventOptions} EventOptions
 * @typedef {import("./event-envelope.mjs").EventOwner} EventOwner
 * @typedef {import("./history-paging.mjs").DirectoryQuery} DirectoryQuery
 * @typedef {Parameters<typeof createDeliverables>[0] & import("./task-admission.mjs").Dependencies["journal"] &
 *   import("./collaboration-cache.mjs").History & {
 *   readonly writable: boolean, readonly lastSeq: number, assertWritable(): void,
 *   append(type: string, owner: EventOwner, data?: Record<string, unknown>,
 *     options?: import("./event-envelope.mjs").AppendOptions): JournalEvent,
 *   collaborations(query?: DirectoryQuery): import("../projection").DirectoryResult,
 *   recoveryCandidates(): Iterable<string | null>,
 *   liveCollaborations(): Iterable<string | null>,
 *   blob(value: unknown, suffix?: "json" | "jsonl"): import("../projection").ContentIdentity
 * }} EngineJournal
 */

// Only this error combines two stages in one public diagnostic.
class TurnCleanupError extends Error {}

/** @extends {EventEmitter<{event: [WrittenEvent], collaborationTerminal: [string]}>} */
export class Engine extends EventEmitter {
  #journal;
  /** @type {(error: unknown) => void} */
  #reportError;
  #creation;
  #residents;
  #scheduler;
  #activityHistory = new ActivityHistory();
  #budget;
  #taskOutcomes;
  #deliverables;
  /** @type {Map<string, {delivery: string, after: number}>} */
  #manifestRepairs = new Map();
  #adapterFactory;
  #issueWorkerEndpoint;
  #openWindow;
  #timer;
  #admission;
  /** @type {"cancel" | "preserve" | undefined} */
  #shutdownMode;
  #cancelling = () => this.#shutdownMode === "cancel";
  /** @type {Set<string>} */
  #submittingReviewerRequests = new Set();
  #artifactOperations = new ArtifactOperations();
  /** @type {Set<Promise<ReviewResult | void>>} */
  #settlingReviewers = new Set();
  /** @type {Set<string>} */
  #publishingReviews = new Set();
  /** @type {Map<string, WorkerSlot>} */
  #workerSlots = new Map();
  #taskWaiters;
  #terminal;
  /** @type {Map<string, Promise<Error[]>>} */
  #collaborationCleanups = new Map();

  /** @param {EngineJournal} journal @param {EngineOptions} [options] */
  constructor(
    journal,
    {
      factory = createAdapter,
      issueWorkerEndpoint,
      workers = availableWorkers,
      maxConcurrent = schedulerDefaults.maxConcurrent,
      queueLimit = schedulerDefaults.queueLimit,
      queueTimeoutMs = schedulerDefaults.queueTimeoutMs,
      quietMs = schedulerDefaults.quietMs,
      hardMs = hardTimeouts,
      ui = async () => {},
      onBackgroundError = console.error,
    } = {},
  ) {
    super();
    this.#journal = journal;
    this.#budget = new BudgetRuntime({
      getCollaboration: (id) => this.get(id),
      record: this.#publish,
      assertLive: (collaboration, epoch) => this.assertLive(collaboration, epoch),
    });
    this.#taskOutcomes = new TaskOutcomes({
      cancelling: this.#cancelling,
      record: this.#publish,
      blob: (text) => this.#journal.blob(text),
      send: (request) => this.send(request),
    });
    this.#deliverables = createDeliverables(journal);
    this.#creation = new CollaborationStart({
      find: id => journal.find(id),
      closed: () => this.closed,
      cleaning: (id) => this.#collaborationCleanups.has(id),
      get: (id) => this.get(id),
      record: this.#publish,
      join: (round, agent) => this.join(round, agent),
      launch: (round) => { void this.#launchCollaborationWindow(round); },
      readHandoff: this.#deliverables.readHandoff,
    });
    this.#adapterFactory = factory;
    this.#issueWorkerEndpoint = issueWorkerEndpoint;
    /** @readonly */
    this.quietMs = quietMs;
    /** @readonly */
    this.hardMs = Object.freeze({ ...hardMs });
    // Preserve the public diagnostic fields for JavaScript consumers too.
    for (const name of ["quietMs", "hardMs"])
      Object.defineProperty(this, name, { writable: false, configurable: false });
    this.#openWindow = ui;
    this.#reportError = (error) => observeSafely(() => onBackgroundError(error));
    this.#scheduler = new TaskScheduler({ maxConcurrent, queueLimit, queueTimeoutMs });
    this.#taskWaiters = new TaskWaiters(
      (id) => this.check(id),
      (id) => typeof id === "string" && this.#scheduler.isRunning(id),
    );
    this.#terminal = new TerminalState({
      record: (...args) => this.record(...args),
      resident: (id) => this.#residents.peek(id),
      revoke: (id) => this.#notifyTerminal(id),
      cancelled: (task) => this.#taskWaiters.notify(task.id, task),
    });
    this.#admission = createTaskAdmission({
      journal, scheduler: this.#scheduler, budget: this.#budget, workers,
    });
    this.#residents = new CollaborationCache({
      journal,
      restore: (round) => this.#terminal.restore(round),
      reserved: () => {
        /** @type {Set<string>} */
        const ids = new Set();
        if (this.#admission.activeCollaboration != null) ids.add(this.#admission.activeCollaboration);
        for (const slot of this.#workerSlots.values())
          if (this.#workerReserved(slot)) ids.add(slot.task.collab_id);
        return ids;
      },
    });
    for (const e of journal.scan({
      types: [projectRegistered, activitySamplesRecorded],
    }))
      this.#reduce(e);
    // Replay only the publication markers. Recover the round itself lazily.
    for (const event of journal.scan({ types: [artifactDelivered, manifestPublished] })) {
      const id = event.collab_id;
      if (!id) continue;
      const delivery = pendingManifest(this.#manifestRepairs.get(id)?.delivery, event);
      if (delivery === undefined) this.#manifestRepairs.delete(id);
      else this.#manifestRepairs.set(id, { delivery, after: 0 });
    }
    // A daemon restart cannot safely resurrect an interrupted external effect.
    for (const id of journal.recoveryCandidates()) {
      const c = this.get(id);
      const pending = Object.values(c.tasks).filter(taskInFlight);
      if (isTerminalCollaboration(c.state)) {
        for (const task of pending)
          this.record(
            c,
            taskEvents.cancelled,
            { reason: "terminal_recovery" },
            { task_id: task.id, agent: task.to },
          );
        continue;
      }
      for (const task of pending)
        this.#taskOutcomes.fail(c, task, "BRIDGE_RESTARTED; inspect prior tool effects before retry");
      if (c.state === "awaiting_review" && c.reviewer !== "user")
        this.invalidateReview(c, "REVIEW_INTERRUPTED_BY_RESTART", "needs_work");
      else if (pending.length)
        this.record(c, collaborationStateChanged, {
          state: "needs_work",
          reason: "bridge_restart",
        });
    }
    this.#timer = setInterval(() => {
      try {
        this.monitor();
      } catch (error) {
        this.#reportError(error);
      }
    }, 1000);
    this.#timer.unref();
  }
  /** @param {JournalEvent} e */
  #reduce(e) {
    if (e.type === projectRegistered) {
      this.#creation.restoreProject(e);
      return;
    }
    if (e.type === activitySamplesRecorded) this.#activityHistory.record(e);
    this.#residents.apply(e);
  }
  // A failing listener cannot prevent the daemon from revoking its grants.
  /** @param {string} id */
  #notifyTerminal(id) {
    for (const listener of this.rawListeners("collaborationTerminal"))
      observeSafely(() => listener.call(this, id), this.#reportError);
  }
  // Direct callers and native worker observations use synchronous failures
  // for control flow. Admission and settlement must finish after commit.
  /** @param {EventOwner} c @param {string} type @param {Record<string, unknown>} data @param {EventOptions} [opts] */
  record(c, type, data, opts) {
    return this.#publish(c, type, data, opts, true);
  }
  /** @param {EventOwner} c @param {string} type @param {Record<string, unknown>} data @param {EventOptions} [opts] */
  #publish = (c, type, data, opts = {}, propagate = false) => {
    return this.#journal.append(type, c, data, {
      ...opts,
      onCommit: (event, snapshot) => {
        this.#reduce(event);
        this.#budget.observeCommit(event);
        if (event.collab_id != null && isTerminalCollaboration(collaborationStateFromEvent(event)))
          this.#notifyTerminal(event.collab_id);
        const finishedId = taskEndedByEvent(event) ? event.task_id : null;
        try {
          for (const listener of this.rawListeners("event")) {
            const notify = () => listener.call(this, snapshot());
            if (propagate) observeRejection(notify(), this.#reportError);
            else observeSafely(notify, this.#reportError);
          }
        } finally {
          if (finishedId != null) this.#taskWaiters.notify(finishedId);
        }
      },
    });
  };
  // Inspect residency without loading a round, updating its recency, or
  // handing callers the maps that own the current project and task objects.
  cachedCollaborationIds() {
    return this.#residents.ids();
  }
  /** @param {string | null} id */
  get(id) {
    return this.#residents.get(id);
  }
  /** @param {DirectoryQuery} [options] */
  collaborations(options) {
    return this.#terminal.directory(this.#journal.collaborations(options));
  }
  get closed() {
    return this.#shutdownMode !== undefined;
  }
  /** @param {Resident} c @param {number} epoch */
  assertLive(c, epoch) {
    if (this.closed) throw new Error("BRIDGE_RELOADING");
    this.#assertCurrentEpoch(c, epoch);
  }
  /** @param {Resident} c @param {number} epoch */
  #assertAdmission(c, epoch) {
    this.assertLive(c, epoch);
    if (!canDispatchEpoch(c.epoch)) throw new Error("NEW_COLLABORATION_REQUIRED: 请核对交接内容后另开合作");
  }
  /** @param {Resident} c @param {number} epoch */
  #assertCurrentEpoch(c, epoch) {
    if (isTerminalCollaboration(c.state) || c.epoch !== epoch)
      throw new Error("COLLABORATION_BARRIER");
  }
  /** @param {import("./collaboration-start.mjs").CreateRequest} request */
  create(request) {
    return this.#creation.create(request);
  }
  /** @param {Resident} c */
  async #launchCollaborationWindow(c) {
    const { id, epoch } = c;
    try {
      await this.#openWindow(c);
    } catch (reason) {
      // Read a possibly dynamic failure before checking the current epoch.
      const error = asError(reason, "UI_LAUNCH_FAILED");
      if (!this.closed && this.#journal.writable) {
        try {
          const current = this.get(id);
          if (current.epoch === epoch && !isTerminalCollaboration(current.state)) {
            this.#publish(current, "ui.launch_failed", { error: error.message });
            return;
          }
        } catch (publicationError) {
          this.#reportError(error);
          this.#reportError(publicationError);
          return;
        }
      }
      this.#reportError(error);
    }
  }
  /** @param {Resident} c @param {string} agent */
  join(c, agent) {
    if (!isParticipant(agent)) throw new Error("Unknown participant");
    if (!c.participants[agent]) this.#publish(c, participantEvents.joined, { agent });
  }
  /**
   * @param {import("./task-events.mjs").TaskRequest} request
   * @param {{applyRetrySelection?: boolean, reviewId?: string}} [options]
   */
  send(request, { applyRetrySelection = false, reviewId } = {}) {
    const c = this.get(request.collab_id);
    const epoch = request.epoch ?? c.epoch;
    const assertAdmission = () => {
      this.#assertAdmission(c, epoch);
      if (reviewId !== undefined && !this.#matchesReview(c, reviewId))
        throw new Error("STALE_REVIEW");
    };
    assertAdmission();
    /** @param {import("./task-admission.mjs").Dispatch} plan @param {string} messageId */
    const publish = (plan, messageId) => {
      const { message, queued, selectExecution, receipt } = plan;
      const { task_id } = receipt;
      const { to, message_type: type } = queued;
      // Recheck after every synchronous callback before the queue commit.
      /** @param {string} event @param {Record<string, unknown>} data @param {EventOptions} [options] */
      const step = (event, data, options) => {
        this.#publish(c, event, data, options);
        assertAdmission();
      };
      assertAdmission();
      this.join(c, to);
      assertAdmission();
      const selection = chooseCoordinator(c, queued);
      if (selection) step(coordinatorSelected, selection);
      if (selectExecution) step(executionSelected, queued.execution, { agent: to });
      if (type !== "review") {
        this.invalidateReview(c, "new_task", "active");
        assertAdmission();
        if (c.state === "needs_work") step(collaborationStateChanged, { state: "active" });
      }
      if (message) step(messageEvents.sent, message, { id: messageId, task_id });
      this.#publish(c, taskEvents.queued, { ...queued, enqueued_at: Date.now() }, { task_id });
      this.assertLive(c, epoch);
      const task = taskById(c.tasks, task_id);
      assertAdmittedTask(task, plan, epoch);
      if (reviewId !== undefined) {
        if (!this.#matchesReview(c, reviewId)) {
          if (task.state === "queued")
            this.#publish(c, taskEvents.cancelled, { reason: "STALE_REVIEW" }, { task_id, agent: to });
          throw new Error("STALE_REVIEW");
        }
        this.#publish(c, reviewEvents.dispatched, { ...receipt, epoch });
        this.assertLive(c, epoch);
        if (taskById(c.tasks, task_id) !== task)
          throw new Error("TASK_ADMISSION_RELOAD_REQUIRED");
      }
      if (task.state === "queued") this.#scheduler.enqueue(task);
    };
    const receipt = this.#admission.admit(c, request, { epoch, applyRetrySelection }, publish);
    if ("duplicate" in receipt) return receipt;
    void this.#launchCollaborationWindow(c);
    this.pump();
    return { ...receipt, epoch: c.epoch };
  }
  /** @param {{collab_id: string, task_id: TaskId, epoch?: number, execution?: unknown}} request */
  retryTask({ collab_id, task_id, epoch, execution }) {
    const c = this.get(collab_id);
    this.#assertAdmission(c, epoch ?? c.epoch);
    const task = taskById(c.tasks, task_id);
    if (
      !task ||
      task.state !== "failed" ||
      task.message_type === "review" ||
      (task.message_type !== undefined && !isTaskMessageType(task.message_type)) ||
      !isParticipant(task.to)
    )
      throw new Error("TASK_NOT_RETRYABLE");
    const selected =
      execution == null
        ? task.execution
        : { ...task.execution, ...normalizeExecution(execution) };
    return this.send({
      collab_id,
      epoch,
      from: task.from,
      to: task.to,
      body: task.body ?? "",
      id: `retry:${task.id}`,
      write_scope: task.write_scope,
      hop: task.hop,
      delegate_depth: task.delegate_depth,
      type: task.message_type,
      reply_to: task.reply_to,
      retry_of: task.id,
      execution: selected,
    }, { applyRetrySelection: execution != null });
  }
  /** @param {Pick<Resident, "id">} collaboration @param {string} agent */
  workerContext(collaboration, agent) {
    const slot = this.#workerSlots.get(workerKey(collaboration, agent));
    if (!slot) return null;
    // Scoped requests follow the latest turn, even when the endpoint was
    // issued earlier. Never expose the live task or its payload to the router.
    const { id, hop, delegate_depth, message_type } = slot.task;
    const running = slot.turn !== null;
    return {
      running,
      reviewing: running && message_type === "review",
      task_id: id,
      hop,
      delegate_depth,
    };
  }
  /** @param {Pick<Resident, "id">} collaboration @param {string} agent */
  workerMcpBinding(collaboration, agent) {
    const slot = this.#workerSlots.get(workerKey(collaboration, agent));
    if (!slot) return null;
    const binding = slot.runtime.mcpBinding;
    return binding ? { ...binding, delegate_depth: slot.task.delegate_depth } : null;
  }
  /** @param {import("./budget-runtime.mjs").BudgetRequest} options */
  planBudget(options) {
    return this.#budget.plan(options);
  }
  /** @param {import("./usage-events.mjs").Refund} proof */
  confirmRefund(proof) {
    return this.#budget.confirmRefund(proof);
  }
  /** @param {WorkerSlot | undefined} slot */
  #workerReserved(slot) {
    return Boolean(
      slot && (slot.retirement || this.#scheduler.hasReservation(slot.task.id)),
    );
  }
  /** @param {WorkerSlot} slot @param {unknown} reason */
  #markCleanupFailed(slot, reason) {
    const error = asError(reason, "PROCESS_TREE_TERMINATION_UNCONFIRMED");
    slot.cleanupFailure = error;
    this.#scheduler.retain(slot.task.id);
    return error;
  }
  /** @param {WorkerSlot} slot @param {Resident} collaboration @param {EventOptions} owner @param {unknown} reason */
  #cleanupFailure(slot, collaboration, owner, reason) {
    const error = this.#markCleanupFailed(slot, reason);
    if (this.#journal.writable)
      this.#publish(collaboration, processCleanupFailed, { error: error.message }, owner);
    else this.#reportError(error);
  }
  dispatchSnapshot() {
    return this.#scheduler.snapshot();
  }
  /** @param {WorkerSlot} slot @param {RecordOutput} record @param {unknown} original @param {unknown} reason */
  #turnCleanupError(slot, record, original, reason) {
    const cleanup = this.#markCleanupFailed(slot, reason);
    if (!this.#journal.writable) {
      this.#reportError(cleanup);
      return original;
    }
    const message = errorMessage(original) ?? "WORKER_FAILED";
    record(processCleanupFailed, { error: cleanup.message, original_error: message });
    return new TurnCleanupError(`${message}; cleanup: ${cleanup.message}`, { cause: original });
  }
  /**
   * @param {import("../projection").WorkspaceCollaboration} c
   * @param {ScheduledTask} task
   * @param {import("./worker-runtime.mjs").WorkerReply} result
   * @param {import("./budget-runtime.mjs").Settlement & {flushOutput(): void}} options
   */
  #publishTaskResult(c, task, result, { flushOutput, ...settlement }) {
    // The provider has returned. Local publication errors must never trip
    // provider quota detection, including the final result blob.
    try {
      const notifySender = this.#budget.settle(c, task, settlement, () => {
        flushOutput();
        return this.#taskOutcomes.complete(c, task, result.text);
      });
      notifySender?.();
    } catch (error) {
      throw isErrorInstance(error, WorkerOutputError) ? error : new WorkerOutputError(error);
    }
  }
  /**
   * Every queued task pins its owner. As long as the previous task stayed
   * queued, the last eviction check still covers the other residents.
   * A start, removal or expiry can publish events and call back into Engine.
   * @param {"dispatch" | "monitor"} mode
   */
  *#queuedTasks(mode) {
    /** @type {ScheduledTask | undefined} */
    let previous;
    for (const task of this.#scheduler.pending()) {
      if (this.closed || !this.#journal.writable || (mode === "dispatch" && !this.#scheduler.hasCapacity())) break;
      const c = this.#residents.get(task.collab_id, previous);
      const key = workerKey(c, task.to);
      yield { task, c, key, slot: this.#workerSlots.get(key) };
      previous = this.#scheduler.isPending(task) ? task : undefined;
    }
  }
  pump() {
    for (const { task, c, key, slot: existing } of this.#queuedTasks("dispatch")) {
      const id = task.id;
      if (isTerminalCollaboration(c.state) || c.epoch !== task.epoch) {
        this.#scheduler.drop(id);
        continue;
      }
      const unavailable = c.participants[task.to]?.unavailable;
      if (
        task.message_type === "result" &&
        !isTaskId(task.retry_of) &&
        unavailable
      ) {
        this.#scheduler.drop(id);
        this.#taskOutcomes.fail(c, task, unavailable);
        continue;
      }
      if (!this.#scheduler.start(id, this.#workerReserved(existing))) continue;
      void this.#runReservedTask(c, task, existing?.runtime)
        .catch((error) => {
          // A committed outcome outlives its follow-up metrics and cleanup.
          // Report those faults without publishing a second terminal state.
          if (this.#journal.writable && !canPublishTaskOutcome(c, task)) return;
          if (!this.#journal.writable || !taskInFlight(task))
            throw isErrorInstance(error, WorkerOutputError) ? error.cause : error;
          const origin = isErrorInstance(error, TurnCleanupError) ? error.cause : error;
          this.#taskOutcomes.fail(c, task, errorMessage(error) ?? "WORKER_FAILED", {
            providerMessage: isErrorInstance(origin, WorkerOutputError) ? undefined : errorMessage(origin),
          });
        })
        .finally(() => {
          const slot = this.#workerSlots.get(key);
          this.#scheduler.finish(
            id,
            // A pending cancellation still owns the write scopes until confirmed retirement.
            slot?.task.id === id && (this.#cancelling() || Boolean(slot.retirement || slot.cleanupFailure)),
          );
          void this.#settleReviewer(c, task).catch(this.#reportError);
          this.#taskWaiters.notify(id);
          this.pump();
        })
        .catch(this.#reportError);
    }
  }
  /** @param {Resident} c @param {ScheduledTask} task @param {WorkerRuntime | undefined} existing */
  async #runReservedTask(c, task, existing) {
    assertWorkspace(c);
    const agent = task.to;
    const runtime = existing ?? new WorkerRuntime(
      this.#adapterFactory.bind(this, agent, { cwd: c.cwd }), this.#reportError,
    );
    const activity = new TaskActivity(agent);
    const alive = () => this.#taskOutcomes.canPublish(c, task);
    const owner = { agent, task_id: task.id };
    /** @type {RecordOutput} */
    const record = (type, data) => { this.record(c, type, data, owner); };
    const observer = createTaskObserver({
      activity,
      isLive: alive,
      priorCounter: session => lastCounter(c, agent, session),
      record,
      blob: (value, suffix) => this.#journal.blob(value, suffix),
    });
    // Keep the latest task for scoped calls, even when its turn ends. Only
    // the verified runtime is reused when a new turn claims the same worker.
    /** @type {WorkerSlot} */
    const slot = { runtime, task, turn: { activity, observer }, retirement: null, cleanupFailure: null };
    this.#workerSlots.set(workerKey(c, agent), slot);
    // An expired attempt may still own cleanup and one verified recovery.
    // Recheck before each worker action. A separate writer can poison the
    // shared journal even when this attempt's observer has seen no error.
    const canDispatch = () => {
      if (!alive()) return false;
      if (observer.error) throw observer.error;
      activity.assertWithinDeadline();
      this.#journal.assertWritable();
      return true;
    };
    const attach = () => runtime.attach(
      observer.receive,
      (signal) => workerLaunchOptions(c, task, this.#issueWorkerEndpoint, signal),
      canDispatch,
    );
    try {
      record(taskEvents.running, { started_at: new Date().toISOString() });
      while (alive()) {
        // A hard-limit retry has its own wait for the first worker event.
        record(participantEvents.observed, activity.current);
        if (!alive()) return;
        try {
          record(usageStarted, { attempt: activity.retries + 1 });
          if (!alive()) return;
          await observer.waitFor(attach);
          if (!canDispatch()) {
            if (!this.#cancelling()) await runtime.terminate();
            return;
          }
          await observer.waitFor(() =>
            runtime.configure(task.execution || {}, task.routing),
          );
          if (!canDispatch()) return;
          this.record(
            c,
            messageEvents.delivered,
            {
              from: task.from,
              to: task.to,
              type: task.message_type || "request",
            },
            { task_id: task.id },
          );
          if (!canDispatch()) return;
          const result = await observer.waitFor(() =>
            runtime.send(taskPrompt(c, task, activity.retries)),
          );
          if (!canDispatch()) return;
          activity.finishExecution();
          this.#publishTaskResult(c, task, result, {
            attempt: activity.retries + 1,
            outcome: "completed",
            report: observer.receipt(result.usage),
            elapsedMs: () => activity.elapsedMs(),
            isLive: alive,
            flushOutput: observer.flush,
          });
          break;
        } catch (error) {
          activity.finishExecution();
          if (!alive()) return;
          error = observer.error ?? error;
          const retiring = isErrorInstance(error, WorkerOutputError)
            ? runtime.detach(observer.receive) : undefined;
          try {
            await activity.interrupting;
            await (retiring ?? runtime.terminate());
            slot.cleanupFailure = null;
          } catch (cleanup) {
            throw this.#turnCleanupError(slot, record, error, cleanup);
          }
          if (!alive()) return;
          if (this.#journal.writable && pendingUsage(task)) {
            this.#budget.settle(c, task, {
              attempt: activity.retries + 1,
              outcome: activity.interrupting ? "timeout" : "failed",
              report: observer.receipt(null),
              elapsedMs: () => activity.elapsedMs(),
              isLive: alive,
            }, () => {});
            if (!alive()) return;
          }
          if (observer.error) throw observer.error;
          if (isErrorInstance(error, WorkerOutputError) || !this.#journal.writable) throw error;
          const recovery = activity.planRecovery(error, c.participants[agent]?.session_id);
          observer.flush();
          if (!alive()) return;
          record(taskEvents.retrying, recovery);
          if (!alive()) return;
          observer.restart();
        } finally {
          const retiring = runtime.detach(observer.receive);
          if (retiring) {
            try {
              await retiring;
            } catch (error) {
              // An accepted cancellation still owns unverified process cleanup.
              if (canPublishTaskOutcome(c, task)) this.#cleanupFailure(slot, c, owner, error);
            }
          }
        }
      }
    } finally {
      await activity.interrupting;
      slot.turn = null;
      if (observer.error || !this.#journal.writable) observer.discard();
      else observer.flush();
      if (alive() && this.#journal.writable)
        this.#publish(c, participantEvents.observed, { state: "waiting", inferred: false }, owner);
      if (alive() && this.#journal.writable)
        this.#publish(c, activitySamplesRecorded, activity.samples(), owner);
      if (alive() && this.#journal.writable)
        this.#publish(c, "metric.silence", this.#activityHistory.summary(agent), owner);
    }
  }
  monitor(t = activityTick()) {
    if (!this.closed && this.#journal.writable) {
      const now = Date.now();
      for (const [id, pending] of this.#manifestRepairs) {
        if (pending.after > now) continue;
        this.#writeManifest(id, pending.delivery);
        break;
      }
    }
    for (const { task, c, slot } of this.#queuedTasks("monitor")) {
      if (this.#scheduler.expire(task.id, t, this.#workerReserved(slot))) {
        this.#taskOutcomes.fail(c, task, "QUEUE_TIMEOUT");
        void this.#settleReviewer(c, task).catch(this.#reportError);
      }
    }
    const threshold = this.#activityHistory.thresholds(this.quietMs);
    for (const slot of this.#workerSlots.values()) {
      if (this.closed) return;
      const { task, turn } = slot;
      if (!turn) continue;
      const { activity } = turn;
      const c = this.get(task.collab_id);
      const current = () =>
        slot.turn === turn && taskInFlight(task) && canPublishTaskOutcome(c, task);
      if (!current()) continue;
      const owner = { agent: task.to, task_id: task.id };
      if (this.#journal.writable) {
        const inferred = activity.inferSilence(t, this.quietMs, () => threshold(task.to));
        if (inferred) this.#publish(c, participantEvents.observed, inferred, owner);
      }
      if (this.closed) return;
      if (!current()) continue;
      const hard = this.hardMs[task.to] ?? defaultHardTimeoutMs;
      const deadline = activity.interruptAtDeadline(t, hard, () =>
        slot.runtime.interruptAfterDeadline((error) => {
          if (!current()) return;
          this.#cleanupFailure(slot, c, owner, error);
        }).catch(this.#reportError),
      );
      if (deadline && this.#journal.writable && current()) this.#publish(c, "agent.hard_limit", deadline, owner);
    }
  }
  /** @param {string} id @param {string} [reason] @param {number} [epoch] */
  async stop(id, reason = "user", epoch) {
    const c = this.get(id);
    if (isTerminalCollaboration(c.state)) {
      const recover = needsTerminalRecovery(c);
      if (c.state === "done" && !recover) throw new Error("Already completed");
      if (recover && c.processes?.verified !== true)
        this.cleanupCollaboration(c, c.state === "stopped");
      let handoff_error;
      if (!c.handoff || c.handoff_error) {
        handoff_error = this.#journal.writable
          ? this.tryHandoff(c)
          : c.handoff_error || "JOURNAL_UNAVAILABLE";
      }
      return {
        state: c.state,
        epoch: c.epoch,
        ...(handoff_error ? { handoff_error } : {}),
      };
    }
    if (epoch != null && c.epoch !== epoch) throw new Error("STALE_EPOCH");
    const { current, persistence_error } = this.#terminal.stop(c, reason);
    this.#artifactOperations.cancelCollaboration(id, new Error("COLLABORATION_BARRIER"));
    this.#scheduler.dropCollaboration(id);
    this.cleanupCollaboration(current);
    const handoff_error = persistence_error ? undefined : this.tryHandoff(current);
    return {
      state: "stopped",
      epoch: current.epoch,
      cleanup: "in_progress",
      ...(handoff_error ? { handoff_error } : {}),
      ...(persistence_error ? { persistence_error } : {}),
    };
  }
  /** @param {Resident} c */
  tryHandoff(c) {
    try {
      const reference = this.#deliverables.writeHandoff(c);
      this.#publish(c, handoffGenerated, reference);
      return undefined;
    } catch (reason) {
      const error = asError(reason, "HANDOFF_WRITE_FAILED");
      try {
        this.#publish(c, handoffFailed, { error: error.message });
      } catch (diagnosticError) {
        c.handoff_error = error.message;
        this.#reportError(diagnosticError);
        throw error;
      }
      return error.message;
    }
  }
  /** @param {[string, WorkerSlot][]} entries @param {boolean} interrupt */
  #retireWorkers(entries, interrupt) {
    return Promise.allSettled(
      entries.map(([key, slot]) => {
        slot.retirement ??= Promise.resolve()
          .then(async () => {
            slot.turn?.observer.discard();
            try {
              await slot.runtime.terminate(interrupt);
            } catch (error) {
              throw this.#markCleanupFailed(slot, error);
            }
            this.#scheduler.release(slot.task.id);
            this.#workerSlots.delete(key);
          })
          .finally(() => { slot.retirement = null; });
        return slot.retirement;
      }),
    );
  }
  /** @param {Resident} c @param {boolean} [interrupt] */
  cleanupCollaboration(c, interrupt = true) {
    const current = this.#collaborationCleanups.get(c.id);
    if (current) return current;
    const jobs = [...this.#workerSlots.entries()].filter(
      ([, slot]) => slot.task.collab_id === c.id,
    );
    // The terminal state or new epoch has already closed task output.
    const cleanup = this.#retireWorkers(jobs, interrupt).then((results) => {
      const errors = rejectionReasons(results);
      this.#terminal.terminated(c, errors.map((error) => error.message));
      this.pump();
      return errors;
    });
    this.#collaborationCleanups.set(c.id, cleanup);
    void cleanup
      .finally(() => this.#collaborationCleanups.delete(c.id))
      .catch(() => {});
    return cleanup;
  }
  /** @param {string} id @param {string} delivery */
  #writeManifest(id, delivery) {
    this.#manifestRepairs.delete(id);
    try {
      const current = this.get(id);
      if (current.manifest_pending === undefined) return;
      delivery = current.manifest_pending;
      this.#deliverables.writeManifest(current);
      this.#publish(current, manifestPublished, { delivery_id: delivery });
    } catch (error) {
      // The delivery is already durable. Defer this round behind other repairs.
      this.#manifestRepairs.set(id, { delivery, after: Date.now() + 30_000 });
      this.#reportError(error);
    }
  }
  /**
   * @param {{collab_id: string, task_id: TaskId, path: string, summary?: string, shared?: boolean,
   *   epoch?: number, request_id?: string}} request
   */
  async deliver({ collab_id, task_id, path, summary = "", shared = true, epoch, request_id }) {
    const c = this.get(collab_id);
    const task = taskById(c.tasks, task_id);
    if (!task) {
      this.assertLive(c, epoch ?? c.epoch);
      throw new Error("Unknown source task");
    }
    // An owner can recover a durable receipt after the stop barrier. Scoped
    // callers must pass the live grant check in RPC before reaching this read.
    const activeEpoch = epoch ?? (isTerminalCollaboration(c.state) ? task.epoch : undefined) ?? c.epoch;
    const agent = task.to;
    const key = requestReceipt(artifactDelivered, request_id, { collab_id, task_id, epoch: activeEpoch, path, summary, shared });
    /** @param {JournalEvent} event */
    const receipt = (event) => {
      if (event.collab_id !== collab_id || event.task_id !== task_id || event.agent !== agent || event.epoch !== activeEpoch)
        throw new Error("IDEMPOTENCY_CONFLICT");
      return {
        ...deliveredFile(event), event_id: event.id,
        ...(this.#manifestRepairs.has(collab_id) ? { manifest_pending: true, notice: "交付已记录，文件清单待修复" } : {}),
      };
    };
    const previous = key?.previous(this.#journal);
    if (previous && !this.closed) return receipt(previous);
    this.assertLive(c, activeEpoch);
    return this.#artifactOperations.deliver(collab_id, task_id, async ({ read, publish }) => {
      const { artifact, assertCurrent } = await read((signal) => this.#deliverables.capture(workspaceDirectory(c), path, { summary, shared, signal }));
      return publish(() => {
        const validate = () => {
          const current = this.get(collab_id);
          this.#assertAdmittedCommit(current, activeEpoch);
          const source = taskById(current.tasks, task_id);
          if (!source) throw new Error("Unknown source task");
          if (source.to !== agent) throw new Error("TASK_SCOPE_MISMATCH");
          assertCurrent();
          return current;
        };
        this.#assertAdmittedCommit(this.get(collab_id), activeEpoch);
        const concurrent = key?.previous(this.#journal);
        if (concurrent) return receipt(concurrent);
        let current = validate();
        if (current.state === "awaiting_review") {
          this.invalidateReview(current, "new_artifact", "active");
          current = validate();
        }
        const event = this.#publish(current, artifactDelivered, {
          ...artifact, ...key?.fields, manifest_pending: true,
        }, { task_id, agent, id: key?.id });
        this.#writeManifest(collab_id, event.id);
        return receipt(event);
      });
    });
  }
  /** @param {Resident} c @param {number} epoch */
  #assertAdmittedCommit(c, epoch) {
    // An idle reload still settles work admitted before shutdown.
    if (this.#shutdownMode === "preserve") this.#assertCurrentEpoch(c, epoch);
    else this.assertLive(c, epoch);
  }
  /** @param {{collab_id: string, artifact_id: string, epoch?: number}} request */
  async reviewArtifact({ collab_id, artifact_id, epoch }) {
    const c = this.get(collab_id);
    const activeEpoch = epoch ?? c.epoch;
    this.assertLive(c, activeEpoch);
    return this.#artifactOperations.reviewArtifact(c.id, async ({ read, publish }) => {
      const source = this.get(collab_id);
      this.#assertAdmittedCommit(source, activeEpoch);
      const artifact = latestArtifacts(source.artifacts).find((item) => item.event_id === artifact_id);
      if (!artifact) throw new Error("ARTIFACT_VERSION_STALE");
      const assertCurrent = await read((signal) => this.#deliverables.verifyForReview(artifact, signal));
      return publish(() => {
        const current = this.get(collab_id);
        this.#assertAdmittedCommit(current, activeEpoch);
        if (!latestArtifacts(current.artifacts).some((item) => sameArtifactVersion(item, artifact)))
          throw new Error("ARTIFACT_VERSION_STALE");
        assertCurrent();
        if (!hasArtifactReview(current, artifact_id))
          this.#publish(current, artifactReviewed, { artifact_id, sha256: artifact.sha256 });
        return { artifact_id, state: current.state, accepted: true };
      });
    });
  }
  /** @param {ReportRequest} report */
  #reportTarget({ collab_id, epoch, text }) {
    const c = this.get(collab_id);
    this.assertLive(c, epoch ?? c.epoch);
    if (typeof text !== "string") throw new Error("INVALID_REPORT_TEXT");
    return c;
  }
  /** @param {ReportRequest} report */
  recordDecision({ collab_id, epoch, text }) {
    const c = this.#reportTarget({ collab_id, epoch, text });
    this.#publish(c, decisionRecorded, { text: text.slice(0, 2000) });
    return { ok: true };
  }
  /** @param {ReportRequest & Pick<EventOptions, "agent"> & {task_id?: TaskId | null}} report */
  reportProgress({ collab_id, epoch, text, agent, task_id }) {
    const c = this.#reportTarget({ collab_id, epoch, text });
    if (agent != null && typeof agent !== "string") throw new Error("INVALID_REPORT_AGENT");
    this.#publish(c, participantEvents.progress, {
      text: text.slice(0, 500), self_reported: true,
    }, { agent, task_id });
    return { ok: true };
  }
  /** @param {CompletionRequest & {task_id: TaskId}} request */
  reportCompletion({ collab_id, task_id, summary, artifacts = [], epoch }) {
    const report = captureCompletion(summary, artifacts);
    /** @returns {TaskReport | Promise<TaskReport>} */
    const attempt = () => {
      const c = this.get(collab_id);
      epoch ??= c.epoch;
      this.assertLive(c, epoch);
      const task = taskById(c.tasks, task_id);
      if (!task || !taskInFlight(task) || task.message_type === "review")
        throw new Error("NO_ACTIVE_WORK_TASK");
      if (report.artifacts.length &&
          !filesDelivered(report.artifacts, c.artifacts.filter((file) => file.source_task === task_id))) {
        const deliveries = this.#artifactOperations.deliveryPublications(c.id, task_id);
        if (deliveries.length) return Promise.all(deliveries).then(attempt);
        throw new Error("Artifact must be declared by this task first");
      }
      this.#publish(c, taskCompletionReported, report, { task_id, agent: task.to });
      return { state: c.state, task_id, reported: true };
    };
    return attempt();
  }
  /** @param {Resident} c @param {string} reason @param {"active" | "needs_work"} state */
  invalidateReview(c, reason, state) {
    if (c.state !== "awaiting_review") return;
    const reviewTask = taskById(c.tasks, c.review_task_id);
    const reviewId = c.review_id;
    this.#publish(c, reviewEvents.invalidated, {
      reason,
      state,
      review_id: reviewId,
    });
    this.#artifactOperations.cancelReview(c.id, reviewId, new Error("STALE_REVIEW"));
    if (reviewTask?.state === "queued") {
      this.#scheduler.drop(reviewTask.id);
      this.#publish(
        c,
        taskEvents.cancelled,
        { reason },
        { task_id: reviewTask.id, agent: reviewTask.to },
      );
    }
  }
  /** @param {CompletionRequest} request */
  complete({ collab_id, summary, artifacts = [], epoch }) {
    const submission = captureCompletion(summary, artifacts);
    /** @returns {ReviewReceipt | Promise<ReviewReceipt>} */
    const attempt = () => {
      const c = this.get(collab_id);
      epoch ??= c.epoch;
      this.assertLive(c, epoch);
      const status = completionStatus(c.tasks);
      if (status.pending) throw new Error("TASKS_STILL_RUNNING");
      if (status.failed.length) throw new Error("FAILED_TASKS_NEED_RETRY");
      if (!status.ready) throw new Error("NO_COMPLETED_WORK");
      const deliveries = this.#artifactOperations.deliveryPublications(c.id);
      if (deliveries.length) return Promise.all(deliveries).then(attempt);
      if (c.state === "awaiting_review")
        return { state: c.state, review_id: c.review_id };
      if (!filesDelivered(submission.artifacts, latestArtifacts(c.artifacts)))
        throw new Error("Artifact must match the latest delivery");
      const automaticReview = c.reviewer !== "user";
      if (automaticReview) this.#assertAdmission(c, epoch);
      if (automaticReview) this.#submittingReviewerRequests.add(c.id);
      try {
        const requested = this.#publish(c, reviewEvents.requested, { ...submission, reviewer: c.reviewer });
        if (automaticReview) this.#requestReviewer(c.id, requested.id);
      } finally {
        this.#submittingReviewerRequests.delete(c.id);
      }
      const current = this.get(c.id);
      return { state: current.state, review_id: current.review_id };
    };
    return attempt();
  }
  /** @param {string} id @param {string} reviewId */
  #requestReviewer(id, reviewId) {
    if (this.#cancelling()) return;
    const c = this.get(id);
    if (
      !this.#matchesReview(c, reviewId) ||
      c.review_task_id ||
      !completionStatus(c.tasks).ready
    )
      return;
    try {
      this.send(reviewerAssignment(c), { reviewId });
    } catch (reason) {
      const error = asError(reason, "REVIEW_DISPATCH_FAILED");
      if (this.#cancelling()) return;
      const current = this.get(id);
      if (this.#matchesReview(current, reviewId))
        this.invalidateReview(current, error.message, "needs_work");
    }
  }
  /** @param {Resident} collaboration @param {string | undefined} reviewId */
  #matchesReview(collaboration, reviewId) {
    return collaboration.state === "awaiting_review" && collaboration.review_id === reviewId;
  }
  /** @param {Resident} c @param {ScheduledTask} task */
  async #settleReviewer(c, task) {
    if (task.id !== c.review_task_id || c.state !== "awaiting_review") return;
    // A timeout may already have admitted a preserving reload. Only cancellation
    // or a failed journal prevents this reviewer from settling its own request.
    if (this.#cancelling() || !this.#journal.writable) return;
    if (task.state !== "completed" || !c.pending_decision) {
      this.invalidateReview(
        c,
        task.error || "REVIEWER_RETURNED_WITHOUT_DECISION",
        "needs_work",
      );
      return;
    }
    const { id, review_id, epoch } = c;
    // Replayed decision fields are evidence for this request. The engine
    // owns the target, epoch and artifact set, even for older event shapes.
    const vote = c.pending_decision;
    if (typeof vote.accept !== "boolean") {
      this.invalidateReview(c, "REVIEW_DECISION_REQUIRED", "needs_work");
      return;
    }
    const settlement = this.review({
      collab_id: id, epoch,
      accept: vote.accept, feedback: vote.feedback, reviewer: vote.reviewer,
      review_id: vote.review_id, task_id: vote.task_id,
    }).catch((reason) => {
      const error = asError(reason, "REVIEW_SETTLEMENT_FAILED");
      if (this.#cancelling() || !this.#journal.writable) return;
      const current = this.get(id);
      if (current.epoch === epoch && this.#matchesReview(current, review_id) && current.review_task_id === task.id)
        this.invalidateReview(current, error.message, "needs_work");
    });
    this.#settlingReviewers.add(settlement);
    try {
      await settlement;
    } finally {
      this.#settlingReviewers.delete(settlement);
    }
  }
  /** @param {ReviewRequest} request @returns {Promise<ReviewResult>} */
  async review({
    collab_id,
    accept,
    feedback = "",
    reviewer = "user",
    review_id,
    task_id,
    epoch,
  }) {
    const c = this.get(collab_id);
    const activeEpoch = epoch ?? c.epoch;
    this.assertLive(c, activeEpoch);
    if (this.#publishingReviews.has(c.id)) throw new Error("STALE_REVIEW");
    if (
      (review_id !== undefined && review_id !== c.review_id) ||
      (task_id !== undefined && task_id !== c.review_task_id)
    )
      throw new Error("STALE_REVIEW");
    if (c.state !== "awaiting_review") throw new Error("Review not pending");
    if (reviewer !== c.reviewer) throw new Error("REVIEWER_MISMATCH");
    if (typeof accept !== "boolean")
      throw new Error("REVIEW_DECISION_REQUIRED");
    if (typeof feedback !== "string") throw new Error("INVALID_REVIEW_FEEDBACK");
    if (!completionStatus(c.tasks).ready) throw new Error("WORK_NOT_COMPLETE");
    const reviewerTask = taskById(c.tasks, c.review_task_id);
    if (reviewerTask && taskInFlight(reviewerTask)) {
      this.#publish(c, reviewEvents.decisionPending, {
        accept,
        feedback,
        reviewer,
        review_id: c.review_id,
        task_id: reviewerTask.id,
      });
      return { state: c.state, settling: true };
    }
    const submission = { id: c.review_id, task: c.review_task_id };
    return this.#artifactOperations.review(c.id, submission.id, async ({ read, publish }) => {
      const source = this.#reviewSubmission(collab_id, activeEpoch, submission);
      const artifacts = accept ? latestArtifacts(source.artifacts) : [];
      const decision = {
        accept, feedback, reviewer, review_id: submission.id,
        artifact_ids: artifacts.map((artifact) => artifact.event_id),
      };
      if (!artifacts.length) return publish(() => this.#publishReview(source, decision, activeEpoch));
      const checks = await read(async (signal) => {
        const checks = [];
        for (const artifact of artifacts) checks.push(await this.#deliverables.verifyForReview(artifact, signal));
        return checks;
      });
      return publish(() => {
        const current = this.#reviewSubmission(collab_id, activeEpoch, submission);
        const latest = latestArtifacts(current.artifacts);
        if (latest.length !== artifacts.length || latest.some((item, index) => !sameArtifactVersion(item, artifacts[index])))
          throw new Error("STALE_REVIEW");
        for (const check of checks) check();
        return this.#publishReview(current, decision, activeEpoch);
      });
    });
  }
  /** @param {string} id @param {number} epoch @param {{id?: string, task?: string}} submission */
  #reviewSubmission(id, epoch, submission) {
    const current = this.get(id);
    this.#assertAdmittedCommit(current, epoch);
    if (!this.#matchesReview(current, submission.id) || current.review_task_id !== submission.task)
      throw new Error("STALE_REVIEW");
    if (!completionStatus(current.tasks).ready) throw new Error("WORK_NOT_COMPLETE");
    return current;
  }
  /**
   * @param {Resident} c
   * @param {ReviewDecision & {accept: boolean, reviewer: string, feedback: string, artifact_ids: string[]}} decision
   * @param {number} epoch
   */
  async #publishReview(c, decision, epoch) {
    const { accept } = decision;
    let cleanup;
    this.#publishingReviews.add(c.id);
    try {
      this.#publish(c, reviewEvents.recorded, decision);
      c = this.get(c.id);
      this.#assertAdmittedCommit(c, epoch);
      if (c.state !== "awaiting_review" || c.review_id !== undefined)
        throw new Error("STALE_REVIEW");
      this.#publish(c, collaborationStateChanged, {
        state: accept ? "done" : "needs_work",
        ...(accept ? { cleanup_pending: true } : {}),
      });
      if (accept) {
        this.#artifactOperations.cancelCollaboration(c.id, new Error("COLLABORATION_BARRIER"));
        cleanup = this.cleanupCollaboration(c, false);
        if (!c.handoff || c.handoff_error) this.tryHandoff(c);
      }
    } catch (error) {
      if (accept && c.state === "done")
        await (cleanup ?? this.cleanupCollaboration(c, false)).catch(this.#reportError);
      throw error;
    } finally {
      this.#publishingReviews.delete(c.id);
    }
    if (cleanup) await cleanup;
    return { state: c.state };
  }
  // The queue event determines ownership. Older task payloads can
  // omit or contradict it, so return the owner alongside the live task.
  /** @template {TaskId} Id @param {Id} id */
  resolveTask(id) {
    if (!isTaskId(id)) throw new Error("TASK_NOT_FOUND");
    const collabId = this.#journal.taskCollaboration(id);
    if (collabId == null) throw new Error("TASK_NOT_FOUND");
    const collaboration = this.#residents.peek(collabId) ?? this.get(collabId);
    const task = taskById(collaboration.tasks, id);
    if (!task) throw new Error("TASK_NOT_FOUND");
    return { collabId, task };
  }
  /** @template {TaskId} Id @param {Id} id */
  check(id) {
    return this.resolveTask(id).task;
  }
  /** @param {TaskId} id @param {number} [ms] @param {{signal?: AbortSignal}} [options] */
  wait(id, ms, options) {
    return this.#taskWaiters.wait(id, ms, options);
  }
  snapshot() {
    const page = this.collaborations({ limit: maxCollaborationPageSize });
    /** @type {Map<string, import("../projection").DirectoryEntry | import("../projection").ProjectedCollaboration>} */
    const rounds = new Map(page.items.map((round) => [round.id, round]));
    for (const round of this.#residents.values()) rounds.set(round.id, round);
    // Keep live task identities inside the engine. In-process readers need the
    // same isolation that the RPC response gets from serialization.
    return {
      projects: this.#creation.projects(),
      collaborations: structuredClone([...rounds.values()]),
      cursor: this.#journal.lastSeq,
      metrics: this.#activityHistory.snapshot(),
    };
  }
  #preserveShutdownBlocked() {
    return this.#creation.starting ||
      Boolean(this.#admission.activeCollaboration &&
        !this.#collaborationCleanups.has(this.#admission.activeCollaboration)) ||
      [...this.#submittingReviewerRequests].some((id) => !this.#collaborationCleanups.has(id)) ||
      [...this.#workerSlots.values()].some((slot) =>
        slot.cleanupFailure ||
        (this.#scheduler.hasReservation(slot.task.id) &&
          !this.#collaborationCleanups.has(slot.task.collab_id))
      ) ||
      [...this.#residents.values()].some(({ tasks }) =>
        Object.values(tasks).some(taskInFlight),
      );
  }
  prepareShutdown(preserve = false) {
    if (preserve) {
      // The release phase may start after an accepted shutdown's cleanup state changes.
      if (this.#shutdownMode !== "preserve" && this.#preserveShutdownBlocked())
        throw new Error("BRIDGE_HAS_ACTIVE_TASKS");
      this.#shutdownMode ??= "preserve";
    } else {
      this.#shutdownMode = "cancel";
    }
    clearInterval(this.#timer);
    if (!preserve) this.#artifactOperations.cancelAll(new Error("BRIDGE_RELOADING"));
    this.#creation.cancelReads();
  }
  /** @param {unknown[]} failures */
  #cancellationTargets(failures) {
    // Snapshot IDs before get() changes residency. Keep first-seen order and
    // remember which terminal rounds still own sessions that need retirement.
    /** @type {Map<string | null, boolean>} */
    const targets = new Map();
    try {
      for (const id of this.#journal.liveCollaborations()) targets.set(id, false);
    } catch (error) {
      failures.push(error);
    }
    for (const id of this.#residents.ids()) targets.set(id, false);
    for (const { task } of this.#workerSlots.values()) targets.set(task.collab_id, true);
    return targets;
  }
  // Capture cleanup synchronously. It may settle and leave the map before
  // the stop receipt arrives, even when that receipt ultimately rejects.
  /** @param {Resident} c @param {boolean} hasWorker @param {Set<Promise<Error[]>>} cleanups */
  #stopForShutdown(c, hasWorker, cleanups) {
    if (isTerminalCollaboration(c.state)) {
      if (hasWorker) cleanups.add(this.cleanupCollaboration(c, c.state === "stopped"));
      return;
    }
    const stopping = this.stop(c.id, "bridge_shutdown", c.epoch);
    const cleanup = this.#collaborationCleanups.get(c.id);
    if (cleanup) cleanups.add(cleanup);
    return stopping;
  }
  async destroy({ preserve = false } = {}) {
    this.prepareShutdown(preserve);
    /** @type {unknown[]} */
    const failures = [];
    const cleanups = new Set(this.#collaborationCleanups.values());
    let remainingWorkers;
    if (preserve) {
      for (;;) {
        const finishing = [...this.#artifactOperations.pending(), ...this.#settlingReviewers];
        if (!finishing.length) break;
        await Promise.allSettled(finishing);
      }
      // A stop already owns its adapter until its termination is verified.
      for (const cleanup of this.#collaborationCleanups.values()) cleanups.add(cleanup);
      if (cleanups.size) await Promise.allSettled([...cleanups]);
      if (this.#preserveShutdownBlocked()) {
        failures.push(new Error("BRIDGE_HAS_ACTIVE_TASKS"));
        for (const slot of this.#workerSlots.values())
          if (slot.cleanupFailure) failures.push(slot.cleanupFailure);
      }
      // Retire idle sessions independently of a failed or still-owned worker.
      remainingWorkers = [...this.#workerSlots].filter(
        ([, slot]) => !slot.cleanupFailure && !this.#scheduler.hasReservation(slot.task.id),
      );
    } else {
      /** @type {Set<string | null>} */
      const unreadable = new Set();
      for (const [id, hasWorker] of this.#cancellationTargets(failures)) {
        let round;
        try {
          round = this.get(id);
          const stopping = this.#stopForShutdown(round, hasWorker, cleanups);
          if (stopping) await stopping;
        } catch (error) {
          failures.push(error);
          // A failed stop still owns its cleanup. Only a failed read leaves
          // a worker that must be retired directly below.
          if (!round) unreadable.add(id);
        }
      }
      // An evicted idle session can outlive its readable collaboration snapshot.
      remainingWorkers = [...this.#workerSlots].filter(
        ([, slot]) => unreadable.has(slot.task.collab_id),
      );
    }
    const retired = await this.#retireWorkers(remainingWorkers, !preserve);
    failures.push(...rejectionReasons(retired));
    for (const cleanup of this.#collaborationCleanups.values()) cleanups.add(cleanup);
    for (const result of await Promise.allSettled([...cleanups])) {
      if (result.status === "rejected") failures.push(result.reason);
      else failures.push(...result.value);
    }
    // Keep the first failure by identity and report each remaining cause
    // once. Even an opaque rejection must reach the daemon as an error.
    const [first, ...later] = Array.from(new Set(failures), (reason) =>
      asError(reason, "BRIDGE_CLEANUP_FAILED"),
    );
    for (const error of later) this.#reportError(error);
    if (first) throw first;
  }
}
