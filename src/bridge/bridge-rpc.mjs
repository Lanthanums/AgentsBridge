import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isAbsolute, relative } from "node:path";
import { readUntilAborted } from "./abortable-read.mjs";
import { artifactDelivered } from "./artifact-events.mjs";
import { blobDigestFromName, blobDirectory, decodeContentBlob } from "./content-blobs.mjs";
import { stopAppliedButNotPersisted } from "./completion.mjs";
import { discover, projectRoot } from "./discover.mjs";
import { taskById } from "./task-events.mjs";

export function createBridgeRpc({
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
  const collaborationPage = (context, options) =>
    context
      ? { items: [context.collaboration], offset: 0, has_more: false }
      : {
          ...engine.collaborations(options),
          cursor: journal.lastSeq,
          directory_read: { instance: directoryInstance, sequence: ++directorySequence },
        };

  function scopedCollaboration(scope) {
    const collaboration = engine.get(scope.collab_id);
    if (collaboration.epoch !== scope.epoch) throw new Error("STALE_EPOCH");
    return collaboration;
  }

  function visibleTask(id, context) {
    const task = engine.check(id);
    if (context && task.collab_id !== context.collaboration.id)
      throw new Error("TASK_SCOPE_MISMATCH");
    return task;
  }

  function requireAssignedTask(context, id) {
    if (context && taskById(context.collaboration.tasks, id)?.to !== context.scope.agent)
      throw new Error("TASK_SCOPE_MISMATCH");
  }

  const operations = {
    ping: {
      run: () => ({ ok: true, version, build_id: buildId, pid: process.pid }),
    },
    capabilities: {
      run: (p, context) => discover({ cwd: (context ? context.collaboration.cwd : p.cwd) || undefined }),
    },
    scopeForProcess: {
      requiresOpen: true,
      ownerOnly: true,
      run: (p) => access.bindProcess(p, address()),
    },
    snapshot: { run: () => engine.snapshot() },
    modelOptions: {
      requiresOpen: true,
      run: (p, context, { signal }) =>
        modelCatalog.query({
          to: p.to,
          cwd: (context ? context.collaboration.cwd : p.cwd) || projectRoot,
          model: p.model,
          refresh: p.refresh,
        }, { signal }),
    },
    collaborations: { run: (p, context) => collaborationPage(context, p) },
    history: {
      run(p, context) {
        const index = collaborationPage(context, { offset: p.index_offset });
        const id = p.collab_id || index.items[0]?.id;
        const collaboration = id ? engine.get(id) : null;
        return {
          collaboration,
          collaborations: index,
          cursor: journal.lastSeq,
          history: id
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
      run(p, context) {
        const task = visibleTask(p.task_id, context);
        return journal.commandHistory({ task_id: p.task_id, collab_id: task.collab_id, before: p.before });
      },
    },
    artifact: {
      run(p) {
        const event = journal.find(p.event_id);
        if (
          !event ||
          event.type !== artifactDelivered ||
          (p.collab_id && p.collab_id !== event.collab_id)
        )
          throw new Error("UNKNOWN_ARTIFACT");
        return event;
      },
    },
    create: {
      requiresOpen: true,
      ownerOnly: true,
      run: (p) => engine.create(p),
    },
    send: {
      requiresOpen: true,
      requiresLiveScope: true,
      blockedInReview: true,
      run(p, context) {
        if (!context) return engine.send(p);
        const { scope, worker } = context;
        if (p.retry_of || p.type) throw new Error("INVALID_SCOPED_REQUEST");
        if (p.to === scope.agent) throw new Error("SELF_DELEGATION");
        return engine.send({
          ...p,
          from: scope.agent,
          hop: (worker?.task?.hop ?? scope.hop) + 1,
          delegate_depth: (worker?.task?.delegate_depth ?? 0) + 1,
        });
      },
    },
    planBudget: {
      requiresOpen: true,
      blocksReviewRequest: (p) =>
        p.profile !== undefined || p.budget !== undefined,
      run: (p, context) =>
        engine.planBudget(context ? { ...p, actor: context.scope.agent } : p),
    },
    check: { run: (p, context) => visibleTask(p.task_id, context) },
    wait: {
      run(p, context, { signal }) {
        visibleTask(p.task_id, context);
        return engine.wait(p.task_id, p.ms, { signal });
      },
    },
    stop: {
      ownerOnly: true,
      async run(p) {
        const result = await engine.stop(
          p.collab_id,
          p.reason || "user",
          p.epoch,
        );
        if (result.persistence_error)
          throw new Error(
            `${stopAppliedButNotPersisted}: ${result.persistence_error}`,
          );
        return result;
      },
    },
    deliver: {
      requiresOpen: true,
      requiresLiveScope: true,
      blockedInReview: true,
      run(p, context) {
        requireAssignedTask(context, p.task_id);
        return engine.deliver(p);
      },
    },
    complete: {
      requiresOpen: true,
      requiresLiveScope: true,
      blockedInReview: true,
      run(p, context) {
        if (!context) return engine.complete(p);
        if (!context.worker?.running) throw new Error("NO_ACTIVE_WORK_TASK");
        return engine.reportCompletion({
          ...p,
          task_id: context.worker.task.id,
        });
      },
    },
    review: {
      requiresOpen: true,
      run(p, context) {
        if (!context) return engine.review(p);
        const { collaboration, scope, worker } = context;
        if (collaboration.reviewer !== scope.agent)
          throw new Error("REVIEWER_MISMATCH");
        if (!worker?.running || worker.task.id !== collaboration.review_task_id)
          throw new Error("STALE_REVIEW");
        return engine.review({
          ...p,
          reviewer: scope.agent,
          task_id: worker.task.id,
        });
      },
    },
    reviewArtifact: {
      requiresOpen: true,
      ownerOnly: true,
      run: (p) => engine.reviewArtifact(p),
    },
    retryTask: {
      requiresOpen: true,
      ownerOnly: true,
      run: (p) => engine.retryTask(p),
    },
    decision: {
      requiresOpen: true,
      requiresLiveScope: true,
      blockedInReview: true,
      run(p, context) {
        const collaboration = context?.collaboration || engine.get(p.collab_id);
        engine.assertLive(collaboration, p.epoch ?? collaboration.epoch);
        engine.record(collaboration, "decision.recorded", {
          text: String(p.text).slice(0, 2000),
        });
        return { ok: true };
      },
    },
    progress: {
      requiresOpen: true,
      requiresLiveScope: true,
      run(p, context) {
        if (p.task_id) requireAssignedTask(context, p.task_id);
        const collaboration = context?.collaboration || engine.get(p.collab_id);
        engine.record(
          collaboration,
          "agent.progress",
          { text: String(p.text).slice(0, 500), self_reported: true },
          { agent: context?.scope.agent || p.agent, task_id: p.task_id },
        );
        return { ok: true };
      },
    },
    events: {
      run: (p) => journal.events(p.after || 0, p.collab_id, p.limit || 1000),
    },
    readRef: {
      requiresOpen: true,
      async run(p, context, { signal }) {
        const path = p.path;
        const subpath = relative(blobDirectory(home), path);
        const collabId = context ? context.collaboration.id : null;
        const isHandoff = subpath.startsWith("..") || isAbsolute(subpath);
        const digest = isHandoff ? undefined : blobDigestFromName(subpath);
        const assertPublished = () => {
          if (isHandoff && !journal.hasHandoffReference(path, collabId))
            throw new Error("Reference outside bridge content");
        };
        assertPublished();
        const readSignal = signal
          ? AbortSignal.any([signal, shutdownSignal])
          : shutdownSignal;
        const body = await readUntilAborted(readSignal, (ioSignal) =>
          readFile(path, { encoding: digest ? undefined : "utf8", signal: ioSignal }),
        );
        readSignal.throwIfAborted();
        if (context) scopedCollaboration(context.scope);
        assertPublished();
        return digest ? decodeContentBlob(body, digest) : body;
      },
    },
    uiClosed: {
      ownerOnly: true,
      run(p) {
        const collaboration = engine.get(p.collab_id);
        ui.closed(collaboration.id);
        engine.record(collaboration, "ui.closed", {});
        return { ok: true };
      },
    },
    shutdown: { ownerOnly: true, run: shutdown },
  };

  return (method, params, scope, options = {}) => {
    const operation =
      typeof method === "string" && Object.hasOwn(operations, method)
        ? operations[method]
        : null;
    if (operation?.requiresOpen && engine.closed)
      throw new Error("BRIDGE_RELOADING");
    let context = null;
    if (scope) {
      const collaboration = scopedCollaboration(scope);
      if (operation?.ownerOnly) throw new Error("CONTROL_REQUIRES_USER_TOKEN");
      if (operation?.requiresLiveScope)
        engine.assertLive(collaboration, scope.epoch);
      params = { ...params, collab_id: collaboration.id, epoch: scope.epoch };
      const worker = engine.workerContext(collaboration, scope.agent);
      if (
        worker?.running &&
        worker.task.message_type === "review" &&
        (operation?.blockedInReview || operation?.blocksReviewRequest?.(params))
      )
        throw new Error("REVIEW_TASK_READ_ONLY");
      context = { collaboration, scope, worker };
    }
    if (!operation) throw new Error(`UNKNOWN_METHOD: ${method}`);
    return operation.run(params, context, options);
  };
}
