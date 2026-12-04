import { EventEmitter } from "node:events";
import { randomUUID, createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { resolve, isAbsolute, relative } from "node:path";
import { availableWorkers, createAdapter } from "./adapters/index.mjs";
import { TaskCommands } from "./task-commands.mjs";
import { TaskActivity, silenceThresholds, summarizeActivity } from "./task-activity.mjs";
import { TaskOutcomes } from "./task-outcomes.mjs";
import { TaskOutput } from "./task-output.mjs";
import {
  collaborationFromStart,
  collaborationProjectionEventTypes,
  projectCollaborationEvent,
  projectCollaborationLifecycle,
} from "./collaboration-events.mjs";
import { commandEvents } from "./command-events.mjs";
import { TaskScheduler } from "./task-scheduler.mjs";
import { admittedTaskReceipt, taskAdmissionKey } from "./task-admission.mjs";
import { WorkerRuntime } from "./worker-runtime.mjs";
import { createDeliverables } from "./deliverables.mjs";
import { ArtifactOperations } from "./artifact-operations.mjs";
import { readUntilAborted } from "./abortable-read.mjs";
import {
  artifactDelivered,
  artifactReviewed,
  latestArtifacts,
} from "./artifact-events.mjs";
import { containsPath } from "./path-containment.mjs";
import {
  defaultHardTimeoutMs,
  hardTimeouts,
  normalizeExecution,
  workerKinds,
} from "./agents.mjs";
import { schedulerDefaults } from "./config.mjs";
import { maxCollaborationPageSize } from "./history-paging.mjs";
import { resolveBudget } from "./budget.mjs";
import { BudgetRuntime } from "./budget-runtime.mjs";
import {
  agentProfiles,
  googleCollaborationRules,
  normalizeRouting,
  routeTask,
} from "./planning.mjs";
import {
  canPublishTaskOutcome,
  collaborationStateFromEvent,
  collaborationStopped,
  completionStatus,
  isTerminalCollaboration,
  needsTerminalRecovery,
  processCleanupFailed,
  processCleanupUnverified,
  processesTerminated,
  projectTerminalOutcome,
} from "./completion.mjs";
import {
  projectTask,
  storeTask,
  taskById,
  taskCompletionReported,
  taskEndedByEvent,
  taskInFlight,
} from "./task-events.mjs";
const now = () => Date.now();
const validParticipant = (agent) =>
  agent === "reviewer" || workerKinds.includes(agent);
const rejectionReasons = (results) => results
  .filter((result) => result.status === "rejected")
  .map((result) => result.reason);

class WorkerOutputError extends Error {
  constructor(cause) {
    super(cause.message, { cause });
  }
}

export class Engine extends EventEmitter {
  #scheduler;
  #budget;
  #taskOutcomes;
  #deliverables;
  #adapterFactory;
  #admittingCollaboration;
  #registeringProjects = new Set();
  #startingCollaborations = 0;
  #shutdownMode;
  #upstreamReadLifetime = new AbortController();
  #submittingReviewerRequests = new Set();
  #artifactOperations = new ArtifactOperations();
  #settlingReviewers = new Set();
  #publishingReviews = new Set();
  #workerSlots = new Map();
  #taskWaiters = new Map();
  #terminalFallbacks = new Map();
  #collaborationCleanups = new Map();

  constructor(
    journal,
    {
      factory = createAdapter,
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
    this.log = journal;
    this.#budget = new BudgetRuntime({
      getCollaboration: (id) => this.get(id),
      record: (collaboration, type, data, options) => this.record(collaboration, type, data, options),
      assertLive: (collaboration, epoch) => this.assertLive(collaboration, epoch),
    });
    this.#taskOutcomes = new TaskOutcomes({
      record: (collaboration, type, data, options) => this.record(collaboration, type, data, options),
      blob: (text) => this.log.blob(text),
      send: (request) => this.send(request),
    });
    this.#deliverables = createDeliverables(journal);
    this.#adapterFactory = factory;
    Object.assign(this, {
      quietMs,
      hardMs,
      ui,
      workers,
      onBackgroundError,
    });
    this.projects = new Map();
    this.collabs = new Map();
    this.#scheduler = new TaskScheduler({ maxConcurrent, queueLimit, queueTimeoutMs });
    this.metrics = {};
    for (const e of journal.scan({
      types: ["project.registered", "metric.samples"],
    }))
      this.#reduce(e);
    // A daemon restart cannot safely resurrect an interrupted external effect.
    for (const id of journal.recoveryCandidates()) {
      const c = this.get(id);
      const pending = Object.values(c.tasks).filter(taskInFlight);
      if (isTerminalCollaboration(c.state)) {
        for (const task of pending)
          this.record(
            c,
            "task.cancelled",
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
        this.record(c, "collaboration.state", {
          state: "needs_work",
          reason: "bridge_restart",
        });
    }
    this.timer = setInterval(() => {
      try {
        this.monitor();
      } catch (error) {
        this.onBackgroundError(error);
      }
    }, 1000);
    this.timer.unref();
  }
  #reduce(e) {
    const d = e.data;
    if (e.type === "project.registered") {
      this.projects.set(e.project_id, d);
      return;
    }
    let c = this.collabs.get(e.collab_id);
    if (e.type === "collaboration.started") {
      c = collaborationFromStart(e);
      this.collabs.set(c.id, c);
    }
    if (e.type === "metric.samples") {
      const m = (this.metrics[e.agent] ??= { first: [], gaps: [] });
      if (d.first_event_ms != null) m.first.push(d.first_event_ms);
      m.first = m.first.slice(-1000);
      m.gaps.push(...d.gaps_ms);
      m.gaps = m.gaps.slice(-10000);
    }
    if (!c) return;
    const taskChange = projectCollaborationEvent(c, e);
    if (taskChange?.previous) Object.assign(taskChange.previous, taskChange.next);
    else if (taskChange) storeTask(c.tasks, e.task_id, taskChange.next);
  }
  record(c, type, data, opts = {}) {
    return this.log.append(type, c, data, {
      ...opts,
      onCommit: (event) => {
        this.#reduce(event);
        this.#budget.observeCommit(event);
        if (isTerminalCollaboration(collaborationStateFromEvent(event)))
          this.emit("collaborationTerminal", event.collab_id);
        this.emit("event", event);
        if (event.task_id && taskEndedByEvent(event)) this.#notifyTaskWaiters(event.task_id);
      },
    });
  }
  get(id) {
    if (!this.collabs.has(id)) {
      for (const e of this.log.scan({ collab_id: id, types: collaborationProjectionEventTypes }))
        this.#reduce(e);
      const hydrated = this.collabs.get(id);
      if (hydrated) this.#applyTerminalFallback(hydrated);
    }
    const c = this.collabs.get(id);
    if (!c) throw new Error("COLLABORATION_NOT_FOUND");
    c.accessed = Date.now();
    for (const old of [...this.collabs.values()].sort(
      (a, b) => (a.accessed || 0) - (b.accessed || 0),
    )) {
      if (this.collabs.size <= 16) break;
      if (
        old.id === id ||
        old.id === this.#admittingCollaboration ||
        Object.values(old.tasks).some(taskInFlight) ||
        [...this.#workerSlots.values()].some(
          (slot) => slot.task.collab_id === old.id && this.#workerReserved(slot),
        )
      )
        continue;
      this.collabs.delete(old.id);
    }
    return c;
  }
  #applyTerminalFallback(view, cancelled) {
    const local = this.#terminalFallbacks.get(view.id);
    if (local?.stop && view.epoch <= local.stop.epoch) {
      const updatedAt = view.updated_at;
      projectCollaborationLifecycle(view, local.stop);
      if (updatedAt > view.updated_at) view.updated_at = updatedAt;
      const cancellation = { ...local.stop, type: "task.cancelled" };
      for (const task of Object.values(view.tasks ?? {})) {
        if (!taskInFlight(task)) continue;
        Object.assign(task, projectTask(task, cancellation));
        cancelled?.push(task);
      }
    }
    if (local?.cleanup && view.epoch <= local.cleanup.epoch)
      projectTerminalOutcome(view, local.cleanup);
    return view;
  }
  collaborations(options) {
    const page = this.log.collaborations(options);
    if (!this.#terminalFallbacks.size) return page;
    return {
      ...page,
      items: page.items.map((item) => this.#applyTerminalFallback({ ...item })),
    };
  }
  get closed() {
    return this.#shutdownMode !== undefined;
  }
  assertLive(c, epoch) {
    if (this.closed) throw new Error("BRIDGE_RELOADING");
    this.#assertCurrentEpoch(c, epoch);
  }
  #assertCurrentEpoch(c, epoch) {
    if (isTerminalCollaboration(c.state) || c.epoch !== epoch)
      throw new Error("COLLABORATION_BARRIER");
  }
  create({
    project_id,
    cwd,
    title,
    goal,
    participants = [],
    upstream,
    budget = {},
    budget_profile,
    reviewer = "user",
    execution = {},
    coordinator,
  }) {
    if (this.closed) throw new Error("BRIDGE_RELOADING");
    if (!cwd || !isAbsolute(cwd)) throw new Error("Absolute cwd required");
    cwd = realpathSync(cwd);
    const workspace = statSync(cwd, { bigint: true });
    if (!workspace.isDirectory()) throw new Error("Invalid cwd");
    if (coordinator != null && !workerKinds.includes(coordinator))
      throw new Error("INVALID_COORDINATOR");
    if (!execution || typeof execution !== "object" || Array.isArray(execution))
      throw new Error("INVALID_EXECUTION_MAP");
    execution = Object.fromEntries(
      Object.entries(execution).map(([agent, options]) => {
        if (!workerKinds.includes(agent)) throw new Error("UNKNOWN_AGENT");
        return [agent, normalizeExecution(options)];
      }),
    );
    if (!goal?.trim()) throw new Error("Self-contained goal required");
    budget = resolveBudget(budget_profile, budget);
    if (!Array.isArray(participants) || !participants.every(validParticipant))
      throw new Error("Unknown participant");
    if (reviewer !== "user" && !workerKinds.includes(reviewer))
      throw new Error("Unknown reviewer");
    project_id ??= `project-${createHash("sha256")
      .update(process.platform === "win32" ? cwd.toLowerCase() : cwd)
      .digest("hex")
      .slice(0, 16)}`;
    const draft = {
      project_id, cwd, title: title || goal.slice(0, 50), goal, reviewer, execution, coordinator, budget,
    };
    if (upstream) {
      this.#projectFor(project_id, cwd);
      return this.#continueCollaboration(upstream, draft, [...participants], workspace);
    }
    return this.#startCollaboration(draft, participants);
  }
  #projectFor(project_id, cwd) {
    const existing = this.projects.get(project_id);
    if (existing?.cwd != null && existing.cwd !== cwd)
      throw new Error("PROJECT_WORKSPACE_MISMATCH");
    if (this.#registeringProjects.has(project_id)) throw new Error("PROJECT_REGISTRATION_IN_PROGRESS");
    return existing;
  }
  #upstreamSource(id) {
    const source = this.get(id);
    if (!isTerminalCollaboration(source.state) || !source.handoff)
      throw new Error("Upstream must be terminal with handoff");
    if (processCleanupUnverified(source) ||
        (source.processes?.verified !== true && this.#collaborationCleanups.has(source.id)))
      throw new Error("STOP_CLEANUP_PENDING");
    return source;
  }
  async #continueCollaboration(id, draft, participants, workspace) {
    const { epoch, state, handoff } = this.#upstreamSource(id);
    const { signal } = this.#upstreamReadLifetime;
    const snapshot = await readUntilAborted(signal, (readSignal) => this.#deliverables.readHandoff(handoff, readSignal));
    const assertCurrent = () => {
      const cwd = realpathSync(draft.cwd);
      const directory = statSync(cwd, { bigint: true });
      if (relative(draft.cwd, cwd) || !directory.isDirectory() || directory.dev !== workspace.dev || directory.ino !== workspace.ino)
        throw new Error("Invalid cwd");
      const current = this.#upstreamSource(id);
      if (current.epoch !== epoch || current.state !== state || current.handoff.event_id !== handoff.event_id ||
          current.handoff.path !== handoff.path || current.handoff.sha256 !== handoff.sha256)
        throw new Error("UPSTREAM_HANDOFF_CHANGED");
      snapshot.assertCurrent();
    };
    return this.#startCollaboration(draft, participants, { handoff: snapshot.handoff, assertCurrent });
  }
  #startCollaboration({ project_id, ...draft }, participants, upstream) {
    if (this.closed) throw new Error("BRIDGE_RELOADING");
    const { cwd } = draft;
    const existing = this.#projectFor(project_id, cwd);
    upstream?.assertCurrent();
    const c = { id: randomUUID(), epoch: 1, project_id };
    const canInitialize = (current) => !this.closed && current.epoch === c.epoch && !isTerminalCollaboration(current.state);
    let current;
    this.#startingCollaborations++;
    try {
      if (!existing) {
        const p = { id: project_id, cwd, title: cwd.split(/[\\/]/).pop() };
        this.#registeringProjects.add(project_id);
        try {
          this.record({ project_id, id: null, epoch: 0 }, "project.registered", p);
        } finally {
          this.#registeringProjects.delete(project_id);
        }
        if (this.closed) throw new Error("BRIDGE_RELOADING");
        upstream?.assertCurrent();
      }
      this.record(c, "collaboration.started", { ...draft, upstream: upstream?.handoff ?? null });
      current = this.get(c.id);
      for (const agent of participants) {
        if (!canInitialize(current)) break;
        this.join(current, agent);
        current = this.get(c.id);
      }
    } finally {
      this.#startingCollaborations--;
    }
    if (canInitialize(current)) void this.#launchCollaborationWindow(current);
    return current;
  }
  async #launchCollaborationWindow(c) {
    const epoch = c.epoch;
    try {
      await this.ui(c);
    } catch (error) {
      if (!this.closed && this.log.writable) {
        try {
          const current = this.get(c.id);
          if (current.epoch === epoch && !isTerminalCollaboration(current.state)) {
            this.record(current, "ui.launch_failed", { error: error.message });
            return;
          }
        } catch (publicationError) {
          this.onBackgroundError(error);
          this.onBackgroundError(publicationError);
          return;
        }
      }
      this.onBackgroundError(error);
    }
  }
  join(c, agent) {
    if (!validParticipant(agent)) throw new Error("Unknown participant");
    if (!c.participants[agent]) this.record(c, "participant.joined", { agent });
  }
  send({
    collab_id,
    from = "user",
    to,
    body,
    id = randomUUID(),
    epoch,
    write_scope = [],
    hop = 0,
    delegate_depth = 0,
    type = "request",
    reply_to = null,
    retry_of,
    execution,
    routing,
  }, { applyRetrySelection = false, reviewId } = {}) {
    const c = this.get(collab_id);
    epoch ??= c.epoch;
    const assertAdmission = () => {
      this.assertLive(c, epoch);
      if (reviewId !== undefined && !this.#matchesReview(c, reviewId))
        throw new Error("STALE_REVIEW");
    };
    assertAdmission();
    const automatic = to === "auto";
    if (automatic && (type !== "request" || retry_of || execution != null))
      throw new Error("AUTO_ROUTE_REQUIRES_REQUEST_WITHOUT_EXECUTION_OVERRIDE");
    if (routing !== undefined && !automatic)
      throw new Error("TASK_ROUTING_REQUIRES_AUTO");
    const requestedRouting = automatic ? normalizeRouting(routing) : null;
    const explicitExecution =
      execution == null ? null : normalizeExecution(execution);
    if (
      explicitExecution &&
      !retry_of &&
      from !== "user" &&
      c.coordinator &&
      from !== c.coordinator
    )
      throw new Error("MODEL_SELECTION_REQUIRES_COORDINATOR");
    const messageId = `message:${id}`;
    const old = this.log.find(messageId);
    if (old) {
      const duplicate = admittedTaskReceipt(old, taskById(c.tasks, old.task_id), {
        collabId: c.id, from, to, body, type, routing: requestedRouting,
        execution: explicitExecution, retryOf: retry_of,
      });
      if (duplicate) return duplicate;
    }
    if (this.#admittingCollaboration) throw new Error("TASK_ADMISSION_IN_PROGRESS");
    // Event listeners run synchronously and can attempt another admission.
    let receipt;
    this.#admittingCollaboration = c.id;
    try {
      if (old) {
        // A subscriber can fail after the queue record is durable, before it is projected.
        if (this.log.taskCollaboration(old.task_id))
          throw new Error("TASK_ADMISSION_RELOAD_REQUIRED");
        if (!old.data.admission_key) throw new Error("TASK_ADMISSION_INCOMPLETE");
      }
      if (
        typeof body !== "string" ||
        !body.trim() ||
        Buffer.byteLength(body) > 32768
      )
        throw new Error(
          "Message must contain 1..32768 bytes; use artifact references",
        );
      this.#scheduler.assertAdmission(type);
      if (
        !Number.isSafeInteger(delegate_depth) ||
        delegate_depth < 0 ||
        (type === "request" && delegate_depth > 2)
      )
        throw new Error("DELEGATION_DEPTH_EXCEEDED: maximum 2");
      if (!Number.isSafeInteger(hop) || hop < 0) throw new Error("INVALID_HOP");
      if (type === "request") this.#budget.assertRequest(c, hop);
      const route = old
        ? old.data.routing
        : automatic && routeTask(
            requestedRouting,
            this.workers({ cwd: c.cwd }).filter((agent) =>
              agent !== from && !c.participants[agent]?.unavailable &&
              c.participants[agent]?.state !== "left"
            ),
          );
      if (route) to = route.selected;
      const taskRouting = route || taskById(c.tasks, retry_of)?.routing;
      const effectiveExecution = old?.data.execution ?? (
        applyRetrySelection ? explicitExecution : {
          ...(c.execution?.[to] || {}),
          ...(explicitExecution || {}),
        }
      );
      const task_id = old?.task_id ?? randomUUID();
      const scopes = write_scope.map((p) => {
        const canonical = realpathSync(resolve(c.cwd, p));
        if (!containsPath(c.cwd, canonical))
          throw new Error("Write scope outside workspace");
        return canonical;
      });
      const admissionKey = taskAdmissionKey({
        write_scope: scopes,
        hop,
        delegate_depth,
        reply_to,
        retry_of,
        execution: explicitExecution,
      }, old, epoch);

      this.join(c, to);
      if (type === "request" && !c.coordinator)
        this.record(c, "collaboration.coordinator", {
          agent: from === "user" ? to : from,
        });
      if (!old && explicitExecution && (!retry_of || applyRetrySelection))
        this.record(c, "execution.selected", effectiveExecution, { agent: to });
      if (type !== "review") {
        this.invalidateReview(c, "new_task", "active");
        if (c.state === "needs_work")
          this.record(c, "collaboration.state", { state: "active" });
      }
      assertAdmission();
      if (!old)
        this.record(
          c,
          "message.sent",
          {
            id,
            from,
            to,
            body,
            type,
            reply_to,
            execution: effectiveExecution,
            admission_key: admissionKey,
            ...(route ? { routing: route } : {}),
            internal: type === "result" || undefined,
          },
          { id: messageId, task_id },
        );
      // A synchronous observer can stop the collaboration while handling a record.
      assertAdmission();
      this.record(
        c,
        "task.queued",
        {
          collab_id: c.id,
          from,
          to,
          body,
          execution: effectiveExecution,
          ...(taskRouting ? { routing: taskRouting } : {}),
          message_type: type,
          reply_to,
          retry_of,
          write_scope: scopes,
          hop,
          delegate_depth,
          enqueued_at: now(),
        },
        { task_id },
      );
      this.assertLive(c, epoch);
      receipt = {
        task_id,
        collab_id: c.id,
        ...(route ? { to, routing: route } : {}),
      };
      const task = taskById(c.tasks, task_id);
      if (reviewId !== undefined) {
        if (!this.#matchesReview(c, reviewId)) {
          if (task.state === "queued")
            this.record(c, "task.cancelled", { reason: "STALE_REVIEW" }, { task_id, agent: to });
          throw new Error("STALE_REVIEW");
        }
        this.record(c, "review.dispatched", { ...receipt, epoch });
        this.assertLive(c, epoch);
      }
      if (task.state === "queued") this.#scheduler.enqueue(task);
    } finally {
      this.#admittingCollaboration = undefined;
    }
    void this.#launchCollaborationWindow(c);
    this.pump();
    return { ...receipt, epoch: c.epoch };
  }
  retryTask({ collab_id, task_id, epoch, execution }) {
    const c = this.get(collab_id);
    this.assertLive(c, epoch ?? c.epoch);
    const task = taskById(c.tasks, task_id);
    if (
      !task ||
      task.state !== "failed" ||
      task.message_type === "review" ||
      !validParticipant(task.to)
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
      body: task.body,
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
  busyKey(c, agent) {
    return `${c.id}:${agent}`;
  }
  workerContext(collaboration, agent) {
    const slot = this.#workerSlots.get(this.busyKey(collaboration, agent));
    if (!slot) return null;
    return {
      task: slot.task,
      running: slot.running,
    };
  }
  workerMcpBinding(collaboration, agent) {
    const slot = this.#workerSlots.get(this.busyKey(collaboration, agent));
    const binding = slot?.runtime.mcpBinding;
    return binding ? { ...binding, delegate_depth: slot.task?.delegate_depth ?? 0 } : null;
  }
  planBudget(options) {
    return this.#budget.plan(options);
  }
  #workerReserved(slot) {
    return Boolean(
      slot && (slot.retirement || this.#scheduler.hasReservation(slot.task.id)),
    );
  }
  #markCleanupFailed(slot, error) {
    slot.cleanupFailure = error;
    this.#scheduler.retain(slot.task.id);
  }
  dispatchSnapshot() {
    return this.#scheduler.snapshot();
  }
  #sessionBlocked(c, task) {
    const slot = this.#workerSlots.get(this.busyKey(c, task.to));
    return this.#workerReserved(slot);
  }
  #publishTaskResult(c, task, result, { observed, startedAt, isLive, flushOutput }) {
    const ref = this.#budget.settle(c, task, { observed, final: result.usage, startedAt, isLive }, () => {
      flushOutput();
      return this.#taskOutcomes.complete(c, task, result.text);
    });
    this.#taskOutcomes.forward(c, task, result.text, ref);
  }
  pump() {
    if (this.closed || !this.log.writable) return;
    for (const task of this.#scheduler.pending()) {
      if (!this.#scheduler.hasCapacity()) break;
      const id = task.id;
      const c = this.get(task.collab_id);
      const key = this.busyKey(c, task.to);
      if (isTerminalCollaboration(c.state) || c.epoch !== task.epoch) {
        this.#scheduler.drop(id);
        continue;
      }
      const unavailable = c.participants[task.to]?.unavailable;
      if (
        task.message_type === "result" &&
        !task.retry_of &&
        unavailable
      ) {
        this.#scheduler.drop(id);
        this.#taskOutcomes.fail(c, task, unavailable);
        continue;
      }
      if (this.#sessionBlocked(c, task)) {
        this.#scheduler.markBlocked(id);
        continue;
      }
      if (!this.#scheduler.start(id)) continue;
      void this.run(c, task)
        .catch((error) => {
          if (!this.log.writable)
            throw error instanceof WorkerOutputError ? error.cause : error;
          this.#taskOutcomes.fail(c, task, error.message, {
            providerError: !(error instanceof WorkerOutputError),
          });
        })
        .finally(() => {
          const slot = this.#workerSlots.get(key);
          this.#scheduler.finish(
            id,
            slot?.task.id === id && Boolean(slot.retirement || slot.cleanupFailure),
          );
          if (this.log.writable)
            void this.settleReviewer(c, task).catch(this.onBackgroundError);
          this.#notifyTaskWaiters(id);
          this.pump();
        })
        .catch(this.onBackgroundError);
    }
  }
  prompt(c, task) {
    const routing = task.routing;
    const acceptance = routing?.acceptance ? `\nAcceptance criteria: ${routing.acceptance}` : "";
    const guidance = task.message_type !== "review" && task.to === c.coordinator
      ? `\nBefore a large fan-out, inspect mesh_budget and plan against the expected task count, retries and usage. Raise only the needed limits with a reason. For additional delegation, use mesh_send with to=auto and a truthful routing kind and complexity, or choose explicitly using these local profiles: ${JSON.stringify(agentProfiles)}. Use routine for small familiar changes, bulk_low_risk only for high-volume repetitive low-requirement work, and 3d with concrete acceptance criteria for Kimi. If no suitable worker is available, keep work local or surface the constraint; do not misclassify.
${googleCollaborationRules}`
      : "";
    return `You are ${task.to} in AgentsBridge Collaboration ${c.id}, epoch ${task.epoch}, task_id ${task.id}.\nProject: ${c.cwd}\nGoal: ${c.goal}\n${c.upstream ? `Upstream handoff (facts only; new CLI session):\n${JSON.stringify(c.upstream)}\n` : ""}Deliverables: ${JSON.stringify(c.artifacts)}\n${task.retry_of ? `Retry of ${task.retry_of}. Check what the earlier run already changed before taking action.\n` : ""}${task.message_type === "result" ? "RESULT notification: consume the returned findings; do not acknowledge back or re-delegate unless genuinely required." : "REQUEST"} from ${task.from}:\n${task.body}${acceptance}\n\nUse the agentsbridge mesh_send tool for additional collaboration only if available, never a legacy bridge. Each send is asynchronous; check tasks with mesh_check or mesh_wait. Do not wait in a loop on the task that invoked you. Do not call yourself. Respect write ownership: ${JSON.stringify(task.write_scope)}; when empty, avoid concurrent writes outside an explicitly assigned scope. Files are delivered using paths and hashes, not full contents. Return your own result even when there are no files. An optional mesh_complete reports your own task only. The bridge confirms your result when this CLI turn succeeds. The coordinator submits the collaboration after all assigned work succeeds. Only the collaboration coordinator ${c.coordinator || "user"} selects model/effort. Adapter execution options for this task: ${JSON.stringify(task.execution || {})}. Use mesh_models to inspect supported choices; never treat a prompt as a model switch or modify global CLI model configuration. Do not launch unrelated agents.${guidance}`;
  }
  async run(c, task) {
    const agent = task.to;
    const key = this.busyKey(c, agent);
    let slot = this.#workerSlots.get(key);
    if (!slot) {
      slot = {
        runtime: new WorkerRuntime(this.#adapterFactory.bind(this, agent, { cwd: c.cwd })),
        running: false,
      };
      this.#workerSlots.set(key, slot);
    }
    slot.running = true;
    slot.task = task;
    const activity = new TaskActivity(agent, now());
    slot.activity = activity;
    const commands = new TaskCommands();
    const alive = () => canPublishTaskOutcome(c, task);
    const failure = Promise.withResolvers();
    let eventError;
    const failEvent = (error) => {
      if (!alive() || eventError) return;
      eventError = new WorkerOutputError(error);
      failure.resolve();
    };
    const awaitWorker = async (start) => {
      if (eventError) throw eventError;
      const result = await Promise.race([start(), failure.promise]);
      if (eventError) throw eventError;
      return result;
    };
    const output = new TaskOutput({
      isLive: () => alive() && !eventError,
      onScheduledError: failEvent,
      record: (type, data) => this.record(c, type, data, { agent: task.to, task_id: task.id }),
      blob: (value, suffix) => this.log.blob(value, suffix),
    });
    const flushOutput = () => {
      try {
        output.flush();
      } catch (error) {
        throw new WorkerOutputError(error);
      }
    };
    slot.output = output;
    let reportedUsage;
    const canReceive = () => alive() && !eventError;
    const canObserve = () => canReceive() && activity.executing;
    const recordEvent = (e) => {
      const time = now();
      // Register the host before publishing any task observations.
      if (e.type === "process_started")
        this.record(
          c,
          "process.started",
          { host_pid: e.data.pid },
          { agent: task.to, task_id: task.id },
        );
      if (!canObserve()) return;
      const latency = activity.firstEventLatency(time);
      if (latency !== undefined) {
        this.record(
          c,
          "metric.first_event",
          { latency_ms: latency },
          { task_id: task.id, agent: task.to },
        );
      }
      if (!canObserve()) return;
      const state = activity.observe(e, time);
      if (state !== undefined) {
        this.record(
          c,
          "agent.state",
          { state, inferred: false },
          { agent: task.to, task_id: task.id },
        );
      }
      if (!canObserve()) return;
      if (e.type === "session") {
        this.record(c, "session.bound", e.data, {
          agent: task.to,
          task_id: task.id,
        });
      } else if (e.type === "execution") {
        this.record(c, "execution.configured", e.data, {
          agent: task.to,
          task_id: task.id,
        });
      } else if (e.type === "native") {
        output.native(e.data);
      } else if (e.type === "tool") {
        const { id, data, type } = commands.observe(e.data, new Date().toISOString());
        const commandOutput = data.output ?? "";
        const ref = this.log.blob(commandOutput);
        const done = type === commandEvents.completed;
        activity.observeCommand(done);
        this.record(
          c,
          type,
          {
            id,
            command: data.command,
            exit_code: data.exit_code ?? null,
            summary: (typeof commandOutput === "string"
              ? commandOutput
              : JSON.stringify(commandOutput)
            ).slice(0, 500),
            output_ref: ref,
            started_at: data.started_at,
            native_status: data.status,
          },
          { agent: task.to, task_id: task.id },
        );
        if (!canObserve()) return;
        this.record(
          c,
          "agent.state",
          {
            state: done ? "working" : "tool",
            action: data.command || data.title,
            action_started_at: new Date().toISOString(),
          },
          { agent: task.to, task_id: task.id },
        );
      } else if (e.type === "text" || e.type === "tool_output") {
        if (e.type === "tool_output") commands.appendOutput(e.data.toolCallId, e.data.text);
        output.text(e.data.text);
      } else if (e.type === "usage") {
        reportedUsage = e.data;
      } else if (e.type === "diagnostic" || e.type === "approval")
        this.record(
          c,
          `cli.${e.type}`,
          {
            ...e.data,
            text: e.data.text?.slice(0, 1000),
            ...(e.data.text ? { full_ref: this.log.blob(e.data.text) } : {}),
          },
          { agent: task.to, task_id: task.id },
        );
    };
    const onEvent = (event) => {
      if (!canReceive()) return;
      try {
        recordEvent(event);
      } catch (error) {
        failEvent(error);
      }
    };
    try {
      this.record(
        c,
        "task.running",
        { started_at: new Date().toISOString() },
        { task_id: task.id, agent: task.to },
      );
      if (alive())
        this.record(
          c,
          "agent.state",
          { state: "working", inferred: false },
          { task_id: task.id, agent: task.to },
        );
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (!alive()) return;
          reportedUsage = undefined;
          const startOptions = () => {
            const sessionId = c.participants[agent]?.session_id;
            const mcpServers = this.mcpServers?.(c, task) || [];
            const env = {
              ...Object.fromEntries(
                (mcpServers[0]?.env || []).map((e) => [e.name, e.value]),
              ),
              AGENTSBRIDGE_COLLAB_ID: c.id,
              AGENTSBRIDGE_EPOCH: String(task.epoch),
              AGENTSBRIDGE_AGENT: task.to,
              MESH_DEPTH: String(task.delegate_depth),
            };
            return {
              cwd: c.cwd,
              sessionId,
              env,
              mcpServers,
            };
          };
          await awaitWorker(() => slot.runtime.attach(onEvent, startOptions, () => {
            if (!alive() || eventError) return false;
            if (activity.hardExceeded) throw new Error("HARD_LIMIT_EXCEEDED");
            return true;
          }));
          if (!alive()) {
            await slot.runtime.terminate();
            return;
          }
          await awaitWorker(() =>
            slot.runtime.configure(task.execution || {}, task.routing),
          );
          if (!alive()) return;
          this.record(
            c,
            "message.delivered",
            {
              from: task.from,
              to: task.to,
              type: task.message_type || "request",
            },
            { task_id: task.id },
          );
          if (!alive()) return;
          const retryNote = activity.retries
            ? "\nThis is the single automatic recovery after the hard time limit. Verify actual filesystem and recorded tool effects before continuing. Never blindly repeat file writes, commits, uploads or previously delivered messages. Resume preserves context but does not prove a prior external action failed."
            : "";
          const result = await awaitWorker(() =>
            slot.runtime.send(this.prompt(c, task) + retryNote),
          );
          if (!alive()) return;
          if (activity.hardExceeded) throw new Error("HARD_LIMIT_EXCEEDED");
          activity.finishExecution();
          this.#publishTaskResult(c, task, result, {
            observed: reportedUsage,
            startedAt: activity.startedAt,
            isLive: alive,
            flushOutput,
          });
          break;
        } catch (error) {
          activity.finishExecution();
          if (!alive()) return;
          error = eventError ?? error;
          if (error instanceof WorkerOutputError) slot.runtime.detach(onEvent);
          try {
            await activity.interrupting;
            await slot.runtime.terminate();
            slot.cleanupFailure = null;
          } catch (cleanup) {
            this.#markCleanupFailed(slot, cleanup);
            if (!this.log.writable) {
              this.onBackgroundError(cleanup);
              throw error;
            }
            this.record(
              c,
              processCleanupFailed,
              { error: cleanup.message, original_error: error.message },
              { agent: task.to, task_id: task.id },
            );
            const failure = new Error(`${error.message}; cleanup: ${cleanup.message}`, {
              cause: error,
            });
            throw error instanceof WorkerOutputError
              ? new WorkerOutputError(failure)
              : failure;
          }
          if (!alive()) return;
          if (eventError) throw eventError;
          if (error instanceof WorkerOutputError || !this.log.writable) throw error;
          const sessionId = c.participants[agent]?.session_id;
          if (attempt === 0 && activity.hardExceeded && sessionId) {
            this.record(
              c,
              "task.retrying",
              {
                reason: "hard_limit",
                session_id: sessionId,
                retry_count: 1,
                warning:
                  "Verify effects of interrupted operations before retrying",
              },
              { task_id: task.id, agent: task.to },
            );
            activity.restart(now());
            commands.discardPendingOutput();
            continue;
          }
          if (activity.hardExceeded && !error.message.startsWith("HARD_LIMIT_EXCEEDED"))
            throw new Error(`HARD_LIMIT_EXCEEDED: ${error.message.trimEnd()}`, { cause: error });
          throw error;
        } finally {
          slot.runtime.detach(onEvent);
        }
      }
    } finally {
      await activity.interrupting;
      slot.running = false;
      slot.output = null;
      if (eventError || !this.log.writable) output.discard();
      else flushOutput();
      if (alive() && this.log.writable)
        this.record(
          c,
          "agent.state",
          { state: "waiting", inferred: false },
          { agent: task.to, task_id: task.id },
        );
      if (alive() && this.log.writable) {
        this.record(
          c,
          "metric.samples",
          activity.samples(),
          { agent: task.to, task_id: task.id },
        );
      }
      if (alive() && this.log.writable) {
        this.record(
          c,
          "metric.silence",
          summarizeActivity(this.metrics[task.to]),
          { agent: task.to, task_id: task.id },
        );
      }
    }
  }
  monitor(t = now()) {
    for (const task of this.#scheduler.pending()) {
      if (!this.log.writable) break;
      const id = task.id;
      const c = this.get(task.collab_id);
      if (this.#scheduler.expire(id, t, this.#sessionBlocked(c, task))) {
        this.#taskOutcomes.fail(c, task, "QUEUE_TIMEOUT");
        void this.settleReviewer(c, task).catch(this.onBackgroundError);
      }
    }
    const threshold = silenceThresholds(this.quietMs, this.metrics);
    for (const slot of this.#workerSlots.values()) {
      if (!slot.running) continue;
      const { task, activity } = slot;
      const c = this.get(task.collab_id);
      const current = () =>
        slot.running && slot.activity === activity && taskInFlight(task) && canPublishTaskOutcome(c, task);
      if (!current()) continue;
      const owner = { agent: task.to, task_id: task.id };
      if (this.log.writable) {
        const inferred = activity.inferSilence(t, this.quietMs, () => threshold(task.to));
        if (inferred) this.record(c, "agent.state", inferred, owner);
      }
      if (!current()) continue;
      const hard = this.hardMs[task.to] ?? defaultHardTimeoutMs;
      const deadline = activity.interruptAtDeadline(t, hard, () =>
        slot.runtime.interruptAfterDeadline((error) => {
          if (!current()) return;
          this.#markCleanupFailed(slot, error);
          if (this.log.writable) this.record(c, processCleanupFailed, { error: error.message }, owner);
          else this.onBackgroundError(error);
        }).catch(this.onBackgroundError),
      );
      if (deadline && this.log.writable && current()) this.record(c, "agent.hard_limit", deadline, owner);
    }
  }
  async stop(id, reason = "user", epoch) {
    let c = this.get(id);
    if (isTerminalCollaboration(c.state)) {
      const recover = needsTerminalRecovery(c);
      if (c.state === "done" && !recover) throw new Error("Already completed");
      if (recover && c.processes?.verified !== true)
        this.cleanupCollaboration(c, c.state === "stopped");
      let handoff_error;
      if (!c.handoff || c.handoff_error) {
        handoff_error = this.log.writable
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
    const stopEpoch = ++c.epoch;
    let persistence_error;
    let stopEvent;
    try {
      // The durable terminal barrier precedes all process operations.
      stopEvent = this.record(c, collaborationStopped, { reason });
      for (const task of Object.values(c.tasks))
        if (taskInFlight(task))
          this.record(
            c,
            "task.cancelled",
            { reason },
            { task_id: task.id, agent: task.to },
          );
    } catch (error) {
      // Storage failure cannot make the control path leave external processes running.
      persistence_error = error.message;
      this.#terminalFallbacks.set(id, {
        ...this.#terminalFallbacks.get(id),
        stop: stopEvent ?? {
          type: collaborationStopped,
          epoch: stopEpoch,
          time: new Date().toISOString(),
          data: { reason },
        },
      });
      c = this.collabs.get(id) ?? c;
      const cancelled = [];
      this.#applyTerminalFallback(c, cancelled);
      if (!stopEvent) this.emit("collaborationTerminal", id);
      for (const task of cancelled) this.#notifyTaskWaiters(task.id, task);
    }
    this.#artifactOperations.cancelCollaboration(id, new Error("COLLABORATION_BARRIER"));
    this.#scheduler.dropCollaboration(id);
    this.cleanupCollaboration(c);
    const handoff_error = persistence_error ? undefined : this.tryHandoff(c);
    return {
      state: "stopped",
      epoch: c.epoch,
      cleanup: "in_progress",
      ...(handoff_error ? { handoff_error } : {}),
      ...(persistence_error ? { persistence_error } : {}),
    };
  }
  tryHandoff(c) {
    try {
      const reference = this.#deliverables.writeHandoff(c);
      this.record(c, "handoff.generated", reference);
    } catch (error) {
      try {
        this.record(c, "handoff.failed", { error: error.message });
      } catch (diagnosticError) {
        c.handoff_error = error.message;
        this.onBackgroundError(diagnosticError);
        throw error;
      }
      return error.message;
    }
  }
  #retireWorkers(entries, interrupt) {
    return Promise.allSettled(
      entries.map(([key, slot]) => {
        slot.retirement ??= Promise.resolve()
          .then(async () => {
            slot.output?.discard();
            try {
              await slot.runtime.terminate(interrupt);
            } catch (error) {
              this.#markCleanupFailed(slot, error);
              throw error;
            }
            if (slot.task) this.#scheduler.release(slot.task.id);
            this.#workerSlots.delete(key);
          })
          .finally(() => { slot.retirement = null; });
        return slot.retirement;
      }),
    );
  }
  cleanupCollaboration(c, interrupt = true) {
    const current = this.#collaborationCleanups.get(c.id);
    if (current) return current;
    const jobs = [...this.#workerSlots.entries()].filter(
      ([, slot]) => slot.task.collab_id === c.id,
    );
    // The terminal state or new epoch has already closed task output.
    const cleanup = this.#retireWorkers(jobs, interrupt).then((results) => {
      const errors = rejectionReasons(results);
      const failures = errors.map((error) => error.message);
      const data = { failures, verified: failures.length === 0 };
      const previous = this.#terminalFallbacks.get(c.id);
      if (previous?.cleanup) {
        if (previous.stop) this.#terminalFallbacks.set(c.id, { stop: previous.stop });
        else this.#terminalFallbacks.delete(c.id);
      }
      try {
        this.record(c, processesTerminated, data);
      } catch (error) {
        this.#terminalFallbacks.set(c.id, {
          ...this.#terminalFallbacks.get(c.id),
          cleanup: {
            type: processesTerminated,
            epoch: c.epoch,
            data: { ...data, persistence_error: error.message },
          },
        });
        this.#applyTerminalFallback(this.collabs.get(c.id) ?? c);
      }
      this.pump();
      return errors;
    });
    this.#collaborationCleanups.set(c.id, cleanup);
    void cleanup
      .finally(() => this.#collaborationCleanups.delete(c.id))
      .catch(() => {});
    return cleanup;
  }
  async deliver({ collab_id, task_id, path, summary = "", shared = true, epoch }) {
    const c = this.get(collab_id);
    const activeEpoch = epoch ?? c.epoch;
    this.assertLive(c, activeEpoch);
    const task = taskById(c.tasks, task_id);
    if (!task) throw new Error("Unknown source task");
    const agent = task.to;
    return this.#artifactOperations.deliver(collab_id, task_id, async ({ read, publish }) => {
      const { artifact, assertCurrent } = await read((signal) => this.#deliverables.capture(c.cwd, path, { summary, shared, signal }));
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
        let current = validate();
        if (current.state === "awaiting_review") {
          this.invalidateReview(current, "new_artifact", "active");
          current = validate();
        }
        const event = this.record(current, artifactDelivered, artifact, { task_id, agent });
        this.#deliverables.writeManifest(this.get(collab_id));
        return { ...artifact, event_id: event.id };
      });
    });
  }
  #assertAdmittedCommit(c, epoch) {
    // An idle reload still settles work admitted before shutdown.
    if (this.#shutdownMode === "preserve") this.#assertCurrentEpoch(c, epoch);
    else this.assertLive(c, epoch);
  }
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
        if (!latestArtifacts(current.artifacts).some((item) => item.event_id === artifact_id))
          throw new Error("ARTIFACT_VERSION_STALE");
        assertCurrent();
        if (!current.artifact_reviews?.[artifact_id])
          this.record(current, artifactReviewed, { artifact_id, sha256: artifact.sha256 });
        return { artifact_id, state: current.state, accepted: true };
      });
    });
  }
  reportCompletion({ collab_id, task_id, summary, artifacts = [], epoch }) {
    const c = this.get(collab_id);
    const activeEpoch = epoch ?? c.epoch;
    this.assertLive(c, activeEpoch);
    const task = taskById(c.tasks, task_id);
    if (!task || !taskInFlight(task) || task.message_type === "review")
      throw new Error("NO_ACTIVE_WORK_TASK");
    const declared = artifacts.every(({ path, sha256 }) => c.artifacts.some(
      (artifact) => artifact.source_task === task_id && artifact.path === path && artifact.sha256 === sha256,
    ));
    if (!declared) {
      const deliveries = this.#artifactOperations.deliveryPublications(c.id, task_id);
      if (deliveries.length)
        return Promise.all(deliveries).then(() => this.reportCompletion({ collab_id, task_id, summary, artifacts, epoch: activeEpoch }));
      throw new Error("Artifact must be declared by this task first");
    }
    this.record(
      c,
      taskCompletionReported,
      { summary, artifacts },
      { task_id, agent: task.to },
    );
    return { state: c.state, task_id, reported: true };
  }
  invalidateReview(c, reason, state) {
    if (c.state !== "awaiting_review") return;
    const reviewTask = taskById(c.tasks, c.review_task_id);
    const reviewId = c.review_id;
    this.record(c, "review.invalidated", {
      reason,
      state,
      review_id: reviewId,
    });
    this.#artifactOperations.cancelReview(c.id, reviewId, new Error("STALE_REVIEW"));
    if (reviewTask?.state === "queued") {
      this.#scheduler.drop(reviewTask.id);
      this.record(
        c,
        "task.cancelled",
        { reason },
        { task_id: reviewTask.id, agent: reviewTask.to },
      );
    }
  }
  complete({ collab_id, summary, artifacts = [], epoch }) {
    const c = this.get(collab_id);
    const activeEpoch = epoch ?? c.epoch;
    this.assertLive(c, activeEpoch);
    const status = completionStatus(c.tasks);
    if (status.pending) throw new Error("TASKS_STILL_RUNNING");
    if (status.failed.length) throw new Error("FAILED_TASKS_NEED_RETRY");
    if (!status.ready) throw new Error("NO_COMPLETED_WORK");
    const deliveries = this.#artifactOperations.deliveryPublications(c.id);
    if (deliveries.length)
      return Promise.all(deliveries).then(() => this.complete({ collab_id, summary, artifacts, epoch: activeEpoch }));
    if (c.state === "awaiting_review")
      return { state: c.state, review_id: c.review_id };
    const latest = latestArtifacts(c.artifacts);
    for (const a of artifacts)
      if (!latest.some((x) => x.path === a.path && x.sha256 === a.sha256))
        throw new Error("Artifact must match the latest delivery");
    const automaticReview = c.reviewer !== "user";
    if (automaticReview) this.#submittingReviewerRequests.add(c.id);
    try {
      const requested = this.record(c, "review.requested", {
        summary,
        artifacts,
        reviewer: c.reviewer,
      });
      if (automaticReview) this.#requestReviewer(c.id, requested.id);
    } finally {
      this.#submittingReviewerRequests.delete(c.id);
    }
    const current = this.get(c.id);
    return { state: current.state, review_id: current.review_id };
  }
  #requestReviewer(id, reviewId) {
    const c = this.get(id);
    if (
      !this.#matchesReview(c, reviewId) ||
      c.review_task_id ||
      !completionStatus(c.tasks).ready
    )
      return;
    try {
      this.send({
        collab_id: c.id,
        from: "bridge",
        to: c.reviewer,
        type: "review",
        body: `You are the designated reviewer. Verify the goal, actual task results and artifact hashes before deciding. Goal: ${c.goal}\nSubmission: ${JSON.stringify(c.review)}\nArtifacts: ${JSON.stringify(c.artifacts)}\nTask results: ${JSON.stringify(Object.values(c.tasks).map((t) => ({ id: t.id, state: t.state, summary: t.summary, result_ref: t.result_ref })))}\nCall mesh_review with accept=true only when verified, otherwise accept=false with concrete feedback. Do not delegate or call complete.`,
      }, { reviewId });
    } catch (error) {
      const current = this.get(id);
      if (this.#matchesReview(current, reviewId))
        this.invalidateReview(current, error.message, "needs_work");
    }
  }
  #matchesReview(collaboration, reviewId) {
    return collaboration.state === "awaiting_review" && collaboration.review_id === reviewId;
  }
  async settleReviewer(c, task) {
    if (task.id !== c.review_task_id || c.state !== "awaiting_review") return;
    if (task.state !== "completed" || !c.pending_decision) {
      this.invalidateReview(
        c,
        task.error || "REVIEWER_RETURNED_WITHOUT_DECISION",
        "needs_work",
      );
      return;
    }
    const { review_id, epoch } = c;
    const settlement = this.review({ collab_id: c.id, ...c.pending_decision }).catch((error) => {
      if (this.#shutdownMode === "cancel" || !this.log.writable) return;
      const current = this.get(c.id);
      if (current.epoch === epoch && current.review_id === review_id && current.review_task_id === task.id)
        this.invalidateReview(current, error.message, "needs_work");
    });
    this.#settlingReviewers.add(settlement);
    try {
      await settlement;
    } finally {
      this.#settlingReviewers.delete(settlement);
    }
  }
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
      (review_id && review_id !== c.review_id) ||
      (task_id && task_id !== c.review_task_id)
    )
      throw new Error("STALE_REVIEW");
    if (c.state !== "awaiting_review") throw new Error("Review not pending");
    if (reviewer !== c.reviewer) throw new Error("REVIEWER_MISMATCH");
    if (typeof accept !== "boolean")
      throw new Error("REVIEW_DECISION_REQUIRED");
    if (!completionStatus(c.tasks).ready) throw new Error("WORK_NOT_COMPLETE");
    const reviewerTask = taskById(c.tasks, c.review_task_id);
    if (reviewerTask && taskInFlight(reviewerTask)) {
      this.record(c, "review.decision_pending", {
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
        if (latest.length !== artifacts.length || latest.some((item, index) => item.event_id !== artifacts[index].event_id))
          throw new Error("STALE_REVIEW");
        for (const check of checks) check();
        return this.#publishReview(current, decision, activeEpoch);
      });
    });
  }
  #reviewSubmission(id, epoch, submission) {
    const current = this.get(id);
    this.#assertAdmittedCommit(current, epoch);
    if (!this.#matchesReview(current, submission.id) || current.review_task_id !== submission.task)
      throw new Error("STALE_REVIEW");
    if (!completionStatus(current.tasks).ready) throw new Error("WORK_NOT_COMPLETE");
    return current;
  }
  async #publishReview(c, decision, epoch) {
    const { accept } = decision;
    let cleanup;
    this.#publishingReviews.add(c.id);
    try {
      this.record(c, "review.recorded", decision);
      c = this.get(c.id);
      this.#assertAdmittedCommit(c, epoch);
      if (c.state !== "awaiting_review" || c.review_id !== undefined)
        throw new Error("STALE_REVIEW");
      this.record(c, "collaboration.state", {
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
        await (cleanup ?? this.cleanupCollaboration(c, false)).catch(this.onBackgroundError);
      throw error;
    } finally {
      this.#publishingReviews.delete(c.id);
    }
    if (cleanup) await cleanup;
    return { state: c.state };
  }
  check(id) {
    const collabId = this.log.taskCollaboration(id);
    if (collabId == null) throw new Error("TASK_NOT_FOUND");
    const collaboration = this.collabs.get(collabId) ?? this.get(collabId);
    const task = taskById(collaboration.tasks, id);
    if (!task || task.id !== id) throw new Error("TASK_NOT_FOUND");
    return task;
  }
  #taskReadyToReturn(id, task) {
    return !taskInFlight(task) &&
      (task.state === "cancelled" || !this.#scheduler.isRunning(id));
  }
  #notifyTaskWaiters(id, transitionedTask) {
    const waiters = this.#taskWaiters.get(id);
    if (!waiters) return;
    const task = transitionedTask ?? this.check(id);
    if (this.#taskReadyToReturn(id, task))
      for (const finish of waiters) finish(task);
  }
  async wait(id, ms = 1000, { signal } = {}) {
    signal?.throwIfAborted();
    const task = this.check(id);
    if (this.#taskReadyToReturn(id, task)) return task;
    return new Promise((resolve, reject) => {
      const waiters = this.#taskWaiters.get(id) ?? new Set();
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        waiters.delete(finish);
        if (!waiters.size) this.#taskWaiters.delete(id);
      };
      const finish = (current) => {
        cleanup();
        resolve(current);
      };
      const onAbort = () => {
        cleanup();
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        try {
          finish(this.check(id));
        } catch (error) {
          cleanup();
          reject(error);
        }
      }, Math.min(Math.max(ms, 0), 10000));
      waiters.add(finish);
      this.#taskWaiters.set(id, waiters);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  snapshot() {
    return {
      projects: [...this.projects.values()],
      collaborations: [
        ...new Map(
          [
            ...this.collaborations({ limit: maxCollaborationPageSize }).items,
            ...this.collabs.values(),
          ].map((c) => [c.id, c]),
        ).values(),
      ],
      cursor: this.log.lastSeq,
      metrics: this.metrics,
    };
  }
  #preserveShutdownBlocked() {
    return this.#startingCollaborations > 0 ||
      Boolean(this.#admittingCollaboration &&
        !this.#collaborationCleanups.has(this.#admittingCollaboration)) ||
      [...this.#submittingReviewerRequests].some((id) => !this.#collaborationCleanups.has(id)) ||
      [...this.#workerSlots.values()].some((slot) =>
        slot.cleanupFailure ||
        (this.#scheduler.hasReservation(slot.task.id) &&
          !this.#collaborationCleanups.has(slot.task.collab_id))
      ) ||
      [...this.collabs.values()].some(({ tasks }) =>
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
      this.#artifactOperations.cancelAll(new Error("BRIDGE_RELOADING"));
    }
    this.#upstreamReadLifetime.abort(new Error("BRIDGE_RELOADING"));
  }
  async destroy({ preserve = false } = {}) {
    this.prepareShutdown(preserve);
    clearInterval(this.timer);
    const failures = [];
    const cleanups = new Set(this.#collaborationCleanups.values());
    if (preserve) {
      let finishing = [...this.#artifactOperations.pending(), ...this.#settlingReviewers];
      while (finishing.length) {
        await Promise.allSettled(finishing);
        finishing = [...this.#artifactOperations.pending(), ...this.#settlingReviewers];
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
      const idleWorkers = [...this.#workerSlots].filter(
        ([, slot]) => !slot.cleanupFailure && !this.#scheduler.hasReservation(slot.task.id),
      );
      const retired = await this.#retireWorkers(idleWorkers, false);
      failures.push(...rejectionReasons(retired));
    } else {
      const ids = new Set();
      try {
        for (const id of this.log.liveCollaborations()) ids.add(id);
      } catch (error) {
        failures.push(error);
      }
      for (const id of this.collabs.keys()) ids.add(id);
      const workerIds = new Set([...this.#workerSlots.values()]
        .map((slot) => slot.task.collab_id));
      for (const id of workerIds) ids.add(id);
      const unreadable = new Set();
      for (const id of ids) {
        let c;
        try {
          c = this.get(id);
        } catch (error) {
          failures.push(error);
          unreadable.add(id);
          continue;
        }
        try {
          if (!isTerminalCollaboration(c.state)) {
            const stopping = this.stop(c.id, "bridge_shutdown", c.epoch);
            const cleaning = this.#collaborationCleanups.get(c.id);
            if (cleaning) cleanups.add(cleaning);
            await stopping;
          } else if (workerIds.has(id)) {
            cleanups.add(this.cleanupCollaboration(c, c.state === "stopped"));
          }
        } catch (error) {
          failures.push(error);
        }
      }
      // An evicted idle session can outlive its readable collaboration snapshot.
      const retired = await this.#retireWorkers(
        [...this.#workerSlots].filter(([, slot]) => unreadable.has(slot.task.collab_id)),
        true,
      );
      failures.push(...rejectionReasons(retired));
    }
    for (const cleanup of this.#collaborationCleanups.values()) cleanups.add(cleanup);
    for (const result of await Promise.allSettled([...cleanups])) {
      if (result.status === "rejected") failures.push(result.reason);
      else failures.push(...result.value);
    }
    const [first, ...later] = new Set(failures);
    for (const error of later) this.onBackgroundError(error);
    if (failures.length) throw first;
  }
}
