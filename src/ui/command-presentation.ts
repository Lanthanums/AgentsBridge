import { isTerminalCollaboration } from "../bridge/completion.mjs";
import { isEventSequence } from "../bridge/history-paging.mjs";
import { taskForEvent, taskInFlight } from "../bridge/task-events.mjs";
import type { Command, Commands } from "./command-pages.ts";
import type { Collaboration } from "./note-model";
import { journalText, journalTime } from "./presentation.ts";

function running(command: Command, round: Collaboration | undefined) {
  if (command.finished || command.superseded === true || !round || command.collab_id !== round.id || isTerminalCollaboration(round.state))
    return false;
  const task = taskForEvent(round.tasks, command);
  // Some explicit recordings contain only tool events.
  if (!task) return true;
  if (task.id !== command.task_id || !taskInFlight(task)) return false;
  if (task.to != null && command.agent != null && task.to !== command.agent) return false;
  if (isEventSequence(task.retry_seq)) return command.seq > task.retry_seq;
  if (task.state !== "retrying") return true;
  // Older bridges only supplied times. Retire a row only on clear evidence.
  return !(journalTime(command.time) < journalTime(task.updated_at));
}

export function runningCommands(commands: Commands, round: Collaboration | undefined) {
  const byAgent = new Map<Command["agent"], Command>();
  for (const command of Object.values(commands)) {
    if (!running(command, round)) continue;
    const previous = byAgent.get(command.agent);
    if (!previous || command.seq > previous.seq) byAgent.set(command.agent, command);
  }
  return byAgent;
}

// Only the projector can tell a start from a later update. Its timestamp
// already includes the event time when the event was a real start.
export function commandRuntime(command: Pick<Command, "started_at">, now: number) {
  const start = journalTime(command.started_at);
  if (!Number.isFinite(start) || !Number.isFinite(now)) return "用时未知";
  return `已运行 ${Math.max(0, Math.floor((now - start) / 1000))} 秒`;
}

export function commandAttempt(command: Pick<Command, "attempt">) {
  return isEventSequence(command.attempt) ? `第 ${command.attempt} 次尝试` : "尝试次数未知";
}

export function commandStatus(command: Command, round: Collaboration | undefined, now: number) {
  if (command.finished)
    return `exit ${journalText(command.exit_code ?? "未提供", "label")} · ${journalText(command.native_status || "已结算", "label")}`;
  if (command.superseded === true) return "未记录结束状态";
  if (running(command, round)) return `执行中 · ${commandRuntime(command, now)}`;
  // The last observation bounds what we can display without inventing a finish.
  const last = journalTime(command.time);
  return last > journalTime(command.started_at)
    ? `未记录结束 · 最后观测时${commandRuntime(command, last)}`
    : "未记录结束状态";
}
