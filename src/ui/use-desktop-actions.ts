import { useCallback, useState } from "react";
import { desktopErrorMessage } from "../desktop/request-contract.mjs";
import type { DesktopBridge, DesktopMethod, DesktopRequest } from "../desktop/renderer-api";

export type DesktopActions = ReturnType<typeof useDesktopActions>["actions"];

// Count user operations, not IPC calls. A dispatch may create a round and then send
// its first message. Navigation and passive reads keep their own cancellation rules.
export function useDesktopActions(api: Pick<DesktopBridge, "request" | "copy" | "openArtifact" | "window">) {
  const [pending, setPending] = useState(0);
  const [notice, setNotice] = useState<{ message: string } | null>(null);

  // A successful retry can retire its own notice, never a newer error
  // (even if both operations failed with the same message).
  const setError = useCallback((message: string) => {
    const issue = message ? { message } : null;
    setNotice(issue);
    return () => setNotice((current) => current === issue ? null : current);
  }, []);

  async function run<T>(operation: () => Promise<T>) {
    setPending((count) => count + 1);
    setError("");
    try {
      return await operation();
    } catch (failure) {
      setError(desktopErrorMessage(failure));
      return undefined;
    } finally {
      setPending((count) => count - 1);
    }
  }

  function request<M extends DesktopMethod>(...args: DesktopRequest<M>) {
    // apply preserves the paired tuple and the receiver across the async boundary.
    return run(() => (api.request<M>).apply(api, args));
  }
  function copy(text: string | undefined) {
    if (text !== undefined) void run(() => api.copy(text));
  }

  function openArtifact(id: string, folder: boolean) {
    void run(() => api.openArtifact(id, folder));
  }

  // A window command has no reply. It cannot release a pending operation
  // or clear a notice. Keep the callback stable across a native drag.
  const onWindow = useCallback<DesktopBridge["window"]>((command) => {
    try {
      api.window(command);
    } catch (failure) {
      setError(desktopErrorMessage(failure));
    }
  }, [api, setError]);

  return {
    actions: { busy: pending > 0, run, request, copy, openArtifact },
    onWindow, error: notice?.message ?? "", setError,
  };
}
