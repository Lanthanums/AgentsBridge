import { isWorkerKind, workerKinds, type ExecutionSelection, type WorkerKind } from "../bridge/agents.mjs";
import { canDispatchEpoch } from "../bridge/completion.mjs";
import { isTaskId } from "../bridge/task-events.mjs";
import type { RecordedTask, TaskId } from "../projection";
import type { CliAvailability, DesktopBridge, DesktopParams } from "../desktop/renderer-api";
import { desktopRequests } from "../desktop/request-contract.mjs";
import { roundScope, type Collaboration } from "./note-model.ts";
import { collaborationTitle } from "./presentation.ts";

type FirstDispatch = DesktopParams["send"] & { epoch: number };

export function draftTarget(round: Collaboration) {
  return { scope: roundScope(round), title: collaborationTitle(round), cwd: round.cwd };
}

// Only failed tasks with an addressable worker can enter either retry flow.
export type RetryTarget = RecordedTask & { readonly id: TaskId; readonly to: WorkerKind; state: "failed" };

export function isRetryTarget(task: RecordedTask): task is RetryTarget {
  return task.state === "failed" && isWorkerKind(task.to) && isTaskId(task.id);
}

export type ParticipantAction = "add" | "remove" | "first";
export type Draft = {
  goal: string;
  execution?: Record<string, ExecutionSelection>;
} & (
  | {
      cwd: string;
      agents: string[];
      upstream?: string;
      upstream_sha256?: string;
      firstDispatch?: FirstDispatch;
      target?: never;
      to?: never;
      retry_task?: never;
    }
  | {
      target: ReturnType<typeof draftTarget>;
      to: string;
      retry_task?: DesktopParams["retryTask"]["task_id"];
      cwd?: never;
      agents?: never;
      upstream?: never;
      upstream_sha256?: never;
      firstDispatch?: never;
    }
);

type DispatchContext = {
  api: Pick<DesktopBridge, "request">;
  sendId(draft: Draft): string;
  setForm(draft: Draft): void;
  setSelected(id: string): void;
};

function sendFirst({ api, setSelected }: DispatchContext, request: FirstDispatch) {
  setSelected(request.collab_id);
  return api.request(desktopRequests.send, request);
}

// The displayed order, submit gate and coordinator all use the same recipients.
// An unknown CLI status is not evidence that a selected worker is missing.
export function prepareDraft(draft: Draft | null, capabilities: CliAvailability | null) {
  const intended = draft?.agents ?? [];
  const available = (agent: string) => capabilities?.[agent]?.available;
  const agents = intended.filter((agent) => available(agent) !== false);
  const choices = draft?.agents && !draft.firstDispatch
    ? workerKinds.map((agent) => ({
        agent,
        available: available(agent),
        selected: agents.includes(agent),
        first: agents[0] === agent,
      }))
    : [];
  return { agents, choices, dispatch: prepareDispatch(draft, agents) };
}

// Edit the original order. A workspace can temporarily hide chosen workers.
export function changeParticipants(
  intended: string[],
  agent: string,
  action: ParticipantAction,
) {
  if (action === "add") return intended.includes(agent) ? intended : [...intended, agent];
  const others = intended.filter((id) => id !== agent);
  return action === "first" ? [agent, ...others] : others;
}

// Only an admitted submit may allocate a send ID, create a round or invoke IPC.
function prepareDispatch(
  draft: Draft | null,
  participants: string[],
): ((context: DispatchContext) => Promise<unknown>) | undefined {
  if (!draft) return;
  const first = draft.firstDispatch;
  if (first) return (context) => sendFirst(context, first);
  if (!draft.goal.trim()) return;

  if (draft.target) {
    if (!draft.to || !canDispatchEpoch(draft.target.scope?.epoch)) return;
    const request = {
      ...draft.target.scope,
      to: draft.to,
      body: draft.goal,
      execution: draft.execution?.[draft.to],
    };
    // An invalid retry must never fall back to sending a second task.
    if (Object.hasOwn(draft, "retry_task")) {
      const task_id = draft.retry_task;
      if (!isTaskId(task_id)) return;
      return ({ api }) => api.request(desktopRequests.retryTask, { ...request, task_id });
    }
    return ({ api, sendId }) => api.request(desktopRequests.send, { ...request, id: sendId(draft) });
  }

  const [coordinator, ...others] = participants;
  if (!draft.cwd.trim() || !coordinator) return;
  return async (context) => {
    const id = context.sendId(draft);
    const created = await context.api.request(desktopRequests.create, {
      request_id: id,
      cwd: draft.cwd,
      goal: draft.goal,
      title: draft.goal.slice(0, 40),
      participants,
      upstream: draft.upstream,
      ...(draft.upstream_sha256 && { upstream_sha256: draft.upstream_sha256 }),
      execution: draft.execution || {},
      coordinator,
    });
    const request = {
      collab_id: created.id,
      epoch: created.epoch,
      id,
      to: coordinator,
      body: `请完成本轮目标：${draft.goal}。可通过 mesh_send 与 ${others.join("、") || "其他参与者"} 协作。请返回本任务结果，有文件时使用 mesh_deliver。`,
    };
    // A failed first send resumes from this point without creating another round.
    context.setForm({ ...draft, firstDispatch: request });
    return sendFirst(context, request);
  };
}
