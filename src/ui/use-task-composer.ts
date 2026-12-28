import { draftTarget, prepareDraft, type Draft, type RetryTarget } from "./task-dispatch.ts";
import { useMemo, useRef, useState } from "react";
import type { Collaboration } from "./note-model";
import type { Participant } from "../projection";
import type { DesktopActions } from "./use-desktop-actions";
import { isWorkerKind, workerKinds } from "../bridge/agents.mjs";
import { desktopRequests } from "../desktop/request-contract.mjs";
import type { CliAvailability, DesktopBridge } from "../desktop/renderer-api";
import { useDebouncedRead } from "./use-debounced-read";

type ComposerOptions = {
  api: Pick<DesktopBridge, "request">;
  collaboration?: Collaboration;
  participants: Pick<Participant, "agent">[];
  connected: boolean;
  replay: boolean;
  actions: Pick<DesktopActions, "busy" | "run">;
  setError: (message: string) => void;
  setSelected: (id: string) => void;
};

function readCliAvailability({
  api,
  cwd,
}: {
  api: ComposerOptions["api"];
  cwd: string;
}): Promise<CliAvailability> {
  return api.request(desktopRequests.capabilities, { cwd: cwd || undefined });
}

export function useTaskComposer({
  api,
  collaboration,
  participants,
  connected,
  replay,
  actions: { busy, run },
  setError,
  setSelected,
}: ComposerOptions) {
  const [form, setForm] = useState<Draft | null>(null);
  const [draftGeneration, setDraftGeneration] = useState(0);
  const submitting = useRef(false);
  const sendIdentity = useRef<{ draft: Draft; id: string } | null>(null);
  const open = (draft: Draft | null) => {
    if (submitting.current) return;
    sendIdentity.current = null;
    setDraftGeneration((generation) => generation + 1);
    setForm(draft);
  };
  const dismiss = () => open(null);
  function sendId(draft: Draft) {
    const existing = sendIdentity.current;
    if (existing?.draft === draft) return existing.id;
    const id = crypto.randomUUID();
    sendIdentity.current = { draft, id };
    return id;
  }
  const firstDispatch = form?.firstDispatch;
  const showCapabilities = Boolean(
    form && !form.target && !firstDispatch && connected && !replay,
  );
  const capabilityCwd = form?.cwd ?? "";
  const capabilityQuery = useMemo(
    () => (showCapabilities ? { api, cwd: capabilityCwd } : null),
    [api, showCapabilities, capabilityCwd, draftGeneration],
  );
  const { current: capabilityResult } = useDebouncedRead(
    capabilityQuery,
    200,
    readCliAvailability,
  );
  const capabilities =
    capabilityResult?.status === "ready" ? capabilityResult.value : null;
  const { agents, choices, dispatch } = prepareDraft(form, capabilities);
  const canSubmit = !busy && !replay && dispatch !== undefined;
  async function submitDraft() {
    if (!canSubmit || submitting.current) return;
    submitting.current = true;
    try {
      await run(async () => {
        await dispatch({ api, sendId, setForm, setSelected });
        sendIdentity.current = null;
        setForm(null);
      });
    } finally {
      submitting.current = false;
    }
  }

  const openNew = (upstream?: string, upstream_sha256?: string) =>
    open({
      goal: "",
      cwd: collaboration?.cwd || "",
      agents: ["codex", "dsh", "kimi"],
      upstream, upstream_sha256,
    });
  function addTask() {
    if (!collaboration) return;
    const to = participants.find(({ agent }) => isWorkerKind(agent))?.agent || workerKinds[0];
    if (!to) {
      setError("没有可接收任务的 agent。");
      return;
    }
    open({
      target: draftTarget(collaboration),
      to,
      goal: "",
      execution: collaboration.execution || {},
    });
  }
  function retryTask(task: RetryTarget) {
    if (!collaboration) return;
    if (typeof task.body !== "string" || !task.body.trim()) {
      setError("任务缺少原始说明，无法调整模型后重试。");
      return;
    }
    open({
      target: draftTarget(collaboration),
      retry_task: task.id,
      to: task.to,
      goal: task.body,
      execution: { [task.to]: task.execution || {} },
    });
  }
  const dialog = form && {
    form,
    agents: form.target ? [form.to] : agents,
    choices,
    busy,
    dismiss,
    onChange(next: Draft) {
      if (!submitting.current) setForm(next);
    },
    onSubmit: canSubmit ? submitDraft : undefined,
  };
  return { dialog, dismiss, openNew, addTask, retryTask };
}
