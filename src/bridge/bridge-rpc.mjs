import { randomUUID } from "node:crypto";
import { isArtifactDelivery } from "./artifact-events.mjs";
import { readBridgeReference } from "./content-blobs.mjs";
import { requestsBudgetUpdate } from "./budget.mjs";
import { collaborationWindowClosed } from "./collaboration-events.mjs";
import { stopAppliedButNotPersisted } from "./completion.mjs";
import { discover, projectRoot } from "./discover.mjs";
import { historySelectionId } from "./history-paging.mjs";
import { isTaskId, taskById } from "./task-events.mjs";

/**
 * @typedef {import("./agents.mjs").WorkerScope} Scope
 * @typedef {"create" | "send" | "planBudget" | "deliver" | "complete" | "review" |
 *   "reviewArtifact" | "retryTask" | "confirmRefund"} DirectCommand
 * @typedef {Pick<import("./engine.mjs").Engine, DirectCommand | "get" | "assertLive" |
 *   "workerContext" | "resolveTask" | "wait" | "stop" | "snapshot" | "collaborations" | "closed" |
 *   "recordDecision" | "reportProgress" | "reportCompletion" | "record">} RpcEngine
 * @typedef {Pick<import("./journal.mjs").Journal, "home" | "lastSeq" | "history" |
 *   "commandHistory" | "find" | "events" | "handoffReference" | "hasBlobReference">} RpcJournal
 * @typedef {Pick<ReturnType<typeof import("./bridge-access.mjs").createBridgeAccess>, "bindProcess">} Access
 * @typedef {import("../model-catalog").CatalogQuery} CatalogQuery
 * @typedef {{scope: Scope, collaboration: ReturnType<RpcEngine["get"]>,
 *   worker: ReturnType<RpcEngine["workerContext"]>}} Context
 * @typedef {import("../session-requests").SessionRequests} SessionRequests
 * @typedef {import("../projection").PageResults} PageResults
 * @typedef {Pick<SessionRequests["taskEvents"], "task_id">} TaskQuery
 * @typedef {{[M in DirectCommand]: Parameters<RpcEngine[M]>[0]} & SessionRequests & {
 *   ping: object, snapshot: object,
 *   scopeForProcess: Parameters<Access["bindProcess"]>[0],
 *   check: TaskQuery, wait: TaskQuery & {ms?: number},
 *   stop: {collab_id: string, epoch?: number, reason?: string},
 *   decision: Parameters<RpcEngine["recordDecision"]>[0],
 *   progress: Parameters<RpcEngine["reportProgress"]>[0],
 *   events: {after?: number, collab_id?: string, limit?: number},
 *   shutdown: {preserve?: boolean, cancel?: boolean}
 * }} RpcRequests
 */

/**
 * Owner-only control is distinct from admitting a scoped worker. A live
 * operation also requires an active epoch, and nonReview bars reviewer turns.
 * @template Request
 * @template [Result=unknown]
 * @typedef {({access: "owner" | "scoped", requiresOpen: boolean} |
 *   {access: "live" | "nonReview", requiresOpen: true}) & {
 *   blocksReviewRequest?: (params: Request) => boolean,
 *   run: (params: Request, context: Context | null, options: {signal?: AbortSignal}) => Result
 * }} Operation
 */

/**
 * @typedef {{
 *   engine: RpcEngine, journal: RpcJournal, access: Access,
 *   modelCatalog: {query(input: CatalogQuery, options: {signal?: AbortSignal}): Promise<import("../model-catalog").CatalogResult>},
 *   ui: Pick<ReturnType<typeof import("./ui-launcher.mjs").uiLauncher>, "closed">,
 *   address(): string, version: string, buildId: string, shutdownSignal: AbortSignal,
 *   shutdown(params: RpcRequests["shutdown"]): {ok: boolean}
 * }} Services
 */

/** @param {Services} services */
function bindOperations({
  engine,
  journal,
  ui,
  access,
  address,
  buildId,
  version,
  shutdownSignal,
  modelCatalog,
  shutdown,
}) {
  const home = journal.home;
  const directoryInstance = randomUUID();
  let directorySequence = 0;
  /** @param {Context | null} context @param {SessionRequests["collaborations"]} options @returns {PageResults["collaborations"]} */
  const collaborationPage = (context, options) =>
    context
      ? { items: [context.collaboration], offset: 0, has_more: false }
      : {
          ...engine.collaborations(options),
          cursor: journal.lastSeq,
          directory_read: { instance: directoryInstance, sequence: ++directorySequence },
        };

  /** @param {Scope} scope */
  function scopedCollaboration(scope) {
    const collaboration = engine.get(scope.collab_id);
    if (collaboration.epoch !== scope.epoch) throw new Error("STALE_EPOCH");
    return collaboration;
  }

  /** @param {TaskQuery["task_id"]} id @param {Context | null} context */
  function visibleTask(id, context) {
    const resolved = engine.resolveTask(id);
    if (context && resolved.collabId !== context.collaboration.id)
      throw new Error("TASK_SCOPE_MISMATCH");
    return resolved;
  }

  /** @param {Context | null} context @param {TaskQuery["task_id"]} id */
  function requireAssignedTask(context, id) {
    if (context && taskById(context.collaboration.tasks, id)?.to !== context.scope.agent)
      throw new Error("TASK_SCOPE_MISMATCH");
  }

  /** @satisfies {{[M in keyof RpcRequests]: Operation<RpcRequests[M], M extends keyof PageResults ? PageResults[M] : unknown>}} */
  const operations = {
    ping: {
      access: "scoped", requiresOpen: false,
      run: () => ({ ok: true, version, build_id: buildId, pid: process.pid }),
    },
    capabilities: {
      access: "scoped", requiresOpen: false,
      run(p, context) {
        const specs = discover({ cwd: (context ? context.collaboration.cwd : p.cwd) || undefined });
        return context
          ? Object.fromEntries(Object.entries(specs).map(([key, { available }]) => [key, { available }]))
          : specs;
      },
    },
    scopeForProcess: {
      access: "owner", requiresOpen: true,
      run: (p) => access.bindProcess(p, address()),
    },
    snapshot: {
      access: "scoped", requiresOpen: false,
      run(_p, context) {
        if (!context) return engine.snapshot();
        const { collaboration } = context;
        return {
          projects: [{ id: collaboration.project_id, cwd: collaboration.cwd, title: collaboration.title }],
          collaborations: [structuredClone(collaboration)],
          cursor: journal.lastSeq,
          metrics: {},
        };
      },
    },
    modelOptions: {
      access: "scoped", requiresOpen: true,
      run: (p, context, { signal }) =>
        modelCatalog.query({
          to: p.to,
          cwd: (context ? context.collaboration.cwd : p.cwd) || projectRoot,
          model: p.model,
          refresh: p.refresh,
        }, { signal }),
    },
    collaborations: {
      access: "scoped", requiresOpen: false,
      run: (p, context) => collaborationPage(context, p),
    },
    history: {
      access: "scoped", requiresOpen: false,
      run(p, context) {
        const index = collaborationPage(context, { offset: p.index_offset });
        const id = historySelectionId(p.collab_id, index.items);
        const collaboration = id ? engine.get(id) : null;
        return {
          collaboration,
          collaborations: index,
          cursor: journal.lastSeq,
          history: collaboration
            ? journal.history({
              collab_id: id,
              before: p.before,
              ...(p.visible_only === true && { visibleTasks: collaboration.tasks }),
            })
            : { events: [], has_older: false },
        };
      },
    },
    taskEvents: {
      access: "scoped", requiresOpen: false,
      run(p, context) {
        const { task, collabId } = visibleTask(p.task_id, context);
        return journal.commandHistory({ task_id: task.id, collab_id: collabId, before: p.before });
      },
    },
    artifact: {
      access: "scoped", requiresOpen: false,
      run(p) {
        const event = journal.find(p.event_id);
        if (!isArtifactDelivery(event, p.collab_id)) throw new Error("UNKNOWN_ARTIFACT");
        return event;
      },
    },
    create: {
      access: "owner", requiresOpen: true,
      run: (p) => engine.create(p),
    },
    send: {
      access: "nonReview", requiresOpen: true,
      run(p, context) {
        if (!context) return engine.send(p);
        const { scope, worker } = context;
        if (p.retry_of !== undefined || p.type !== undefined) throw new Error("INVALID_SCOPED_REQUEST");
        if (p.to === scope.agent) throw new Error("SELF_DELEGATION");
        return engine.send({
          ...p,
          from: scope.agent,
          hop: (worker?.hop ?? scope.hop) + 1,
          delegate_depth: (worker?.delegate_depth ?? 0) + 1,
        });
      },
    },
    confirmRefund: {
      access: "owner", requiresOpen: true,
      run: (p) => engine.confirmRefund(p),
    },
    planBudget: {
      access: "scoped", requiresOpen: true,
      blocksReviewRequest: requestsBudgetUpdate,
      run: (p, context) =>
        engine.planBudget(context ? { ...p, actor: context.scope.agent } : p),
    },
    check: {
      access: "scoped", requiresOpen: false,
      run: (p, context) => visibleTask(p.task_id, context).task,
    },
    wait: {
      access: "scoped", requiresOpen: false,
      run(p, context, { signal }) {
        visibleTask(p.task_id, context);
        return engine.wait(p.task_id, p.ms, { signal });
      },
    },
    stop: {
      access: "owner", requiresOpen: false,
      async run(p) {
        const result = await engine.stop(
          p.collab_id,
          p.reason || "user",
          p.epoch,
        );
        if ("persistence_error" in result && result.persistence_error)
          throw new Error(
            `${stopAppliedButNotPersisted}: ${result.persistence_error}`,
          );
        return result;
      },
    },
    deliver: {
      access: "nonReview", requiresOpen: true,
      run(p, context) {
        requireAssignedTask(context, p.task_id);
        return engine.deliver(p);
      },
    },
    complete: {
      access: "nonReview", requiresOpen: true,
      run(p, context) {
        if (!context) return engine.complete(p);
        if (!context.worker?.running) throw new Error("NO_ACTIVE_WORK_TASK");
        return engine.reportCompletion({
          ...p,
          task_id: context.worker.task_id,
        });
      },
    },
    review: {
      access: "scoped", requiresOpen: true,
      run(p, context) {
        if (!context) return engine.review(p);
        const { collaboration, scope, worker } = context;
        if (collaboration.reviewer !== scope.agent)
          throw new Error("REVIEWER_MISMATCH");
        if (!worker?.running || worker.task_id !== collaboration.review_task_id)
          throw new Error("STALE_REVIEW");
        return engine.review({
          ...p,
          reviewer: scope.agent,
          task_id: worker.task_id,
        });
      },
    },
    reviewArtifact: {
      access: "owner", requiresOpen: true,
      run: (p) => engine.reviewArtifact(p),
    },
    retryTask: {
      access: "owner", requiresOpen: true,
      run: (p) => engine.retryTask(p),
    },
    decision: {
      access: "nonReview", requiresOpen: true,
      run: (p) => engine.recordDecision(p),
    },
    progress: {
      access: "live", requiresOpen: true,
      run(p, context) {
        if (p.task_id != null) {
          if (!isTaskId(p.task_id)) throw new Error("INVALID_TASK_ID");
          requireAssignedTask(context, p.task_id);
        }
        return engine.reportProgress(context ? { ...p, agent: context.scope.agent } : p);
      },
    },
    events: {
      access: "scoped", requiresOpen: false,
      // On the wire zero requests the default page. Direct journal reads clamp it to one.
      run: (p) => journal.events(p.after || 0, p.collab_id, p.limit || undefined),
    },
    readRef: {
      access: "scoped", requiresOpen: true,
      async run({ path, sha256 }, context, { signal }) {
        const collabId = context ? context.collaboration.id : null;
        const grantedBlob = collabId !== null && typeof path === "string" && journal.hasBlobReference(path, collabId);
        if (context && !grantedBlob && (typeof path !== "string" || !journal.handoffReference(path, collabId, sha256)))
          throw new Error("Reference outside bridge content");
        return readBridgeReference(home, path, {
          sha256,
          signal: signal ? AbortSignal.any([signal, shutdownSignal]) : shutdownSignal,
          authorize(requiresHandoff) {
            if (context) scopedCollaboration(context.scope);
            return (!requiresHandoff && (!context || grantedBlob)) || journal.handoffReference(path, collabId, sha256);
          },
        });
      },
    },
    uiClosed: {
      access: "owner", requiresOpen: false,
      run(p) {
        const collaboration = engine.get(p.collab_id);
        ui.closed(collaboration.id);
        engine.record(collaboration, collaborationWindowClosed, {});
        return { ok: true };
      },
    },
    shutdown: {
      access: "owner", requiresOpen: false,
      run: shutdown,
    },
  };

  return { operations, engine, scopedCollaboration };
}

/**
 * The wire dispatcher handles arbitrary method names. Preserve the actual
 * replies of each registered operation before that dynamic lookup.
 * @typedef {ReturnType<typeof bindOperations>["operations"]} Operations
 * @typedef {{[M in keyof Operations]: Awaited<ReturnType<Operations[M]["run"]>>}} RpcResults
 */

/** @param {Services} services */
export function createBridgeRpc(services) {
  const { operations, engine, scopedCollaboration } = bindOperations(services);
  /** @param {unknown} name @returns {name is keyof RpcRequests} */
  const known = (name) => typeof name === "string" && Object.hasOwn(operations, name);

  /**
   * @param {unknown} method
   * @param {object} params
   * @param {Scope | undefined} scope
   * @param {{signal?: AbortSignal}} [options]
   */
  return (method, params, scope, options = {}) => {
    // Only the wire boundary is dynamic. Handlers validate their input and
    // use a distinct request shape for each operation above.
    const operation = known(method) ? /** @type {Operation<object>} */ (operations[method]) : null;
    if (operation?.requiresOpen && engine.closed)
      throw new Error("BRIDGE_RELOADING");
    let context = null;
    if (scope) {
      const collaboration = scopedCollaboration(scope);
      if (operation?.access === "owner") throw new Error("CONTROL_REQUIRES_USER_TOKEN");
      if (operation?.access === "live" || operation?.access === "nonReview")
        engine.assertLive(collaboration, scope.epoch);
      params = { ...params, collab_id: collaboration.id, epoch: scope.epoch };
      const worker = engine.workerContext(collaboration, scope.agent);
      if (
        worker?.reviewing &&
        (operation?.access === "nonReview" || operation?.blocksReviewRequest?.(params))
      )
        throw new Error("REVIEW_TASK_READ_ONLY");
      context = { collaboration, scope, worker };
    }
    if (!operation) throw new Error(`UNKNOWN_METHOD: ${method}`);
    return operation.run(params, context, options);
  };
}
