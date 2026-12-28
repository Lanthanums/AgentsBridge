import { useCallback, useEffect, useRef } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import type { DesktopBridge } from "../desktop/renderer-api";
import { desktopErrorMessage } from "../desktop/request-contract.mjs";

type Drag = {
  id: number;
  started: Promise<boolean>;
  released: boolean;
};

export function useCompactGestures(
  api: Pick<DesktopBridge, "dragStart" | "dragEnd" | "dockPreview">,
  onWindow: DesktopBridge["window"],
  reportError: (message: string) => void,
) {
  const current = useRef<Drag | null>(null);
  // The native window already cleared its drag when it became hidden.
  const suspend = useCallback(() => { current.current = null; }, []);

  function start(event: PointerEvent<HTMLElement>) {
    const { button, currentTarget, target, pointerId } = event;
    if (button !== 0 || (current.current && !current.current.released)) return;
    if (currentTarget.tagName !== "BUTTON" && target instanceof Element && target.closest("button")) return;
    try {
      currentTarget.setPointerCapture(pointerId);
      const drag: Drag = {
        id: pointerId,
        released: false,
        started: api.dragStart().then(
          (result) => Boolean(result?.started),
          (error) => {
            if (current.current === drag) reportError(desktopErrorMessage(error));
            return false;
          },
        ),
      };
      current.current = drag;
    } catch (error) {
      reportError(desktopErrorMessage(error));
    }
  }

  const finish = useCallback(async (reason?: string, pointerId?: number, openOnClick = false) => {
    const drag = current.current;
    if (!drag || drag.released || (pointerId !== undefined && drag.id !== pointerId)) return;
    drag.released = true;
    try {
      // Send the release immediately, even when the start response is still in flight.
      const result = await api.dragEnd(reason);
      if (openOnClick && result.started && !result.moved && await drag.started && current.current === drag)
        onWindow("expand");
    } catch (error) {
      if (current.current === drag) reportError(desktopErrorMessage(error));
    } finally {
      if (current.current === drag) current.current = null;
    }
  }, [api, onWindow, reportError]);

  useEffect(() => {
    const blur = () => void finish("renderer-blur");
    window.addEventListener("blur", blur);
    return () => {
      current.current = null;
      window.removeEventListener("blur", blur);
    };
  }, [finish]);

  function dragProps(openOnClick: boolean) {
    return {
      onPointerDown: start,
      onPointerUp(event: PointerEvent<HTMLElement>) {
        const { pointerId, currentTarget } = event;
        if (current.current?.id !== pointerId) return;
        void finish(undefined, pointerId, openOnClick);
        if (currentTarget.hasPointerCapture(pointerId)) currentTarget.releasePointerCapture(pointerId);
      },
      onPointerCancel: (event: PointerEvent<HTMLElement>) => void finish("pointer-cancel", event.pointerId),
      onLostPointerCapture: (event: PointerEvent<HTMLElement>) => void finish("lost-capture", event.pointerId),
    };
  }

  // Preview changes are best effort and must not clear operation failures.
  async function preview(show: boolean) {
    try {
      await api.dockPreview(show);
    } catch {}
  }
  return {
    suspend,
    floater: dragProps(false),
    showPreview: () => void preview(true),
    ball: {
      ...dragProps(true),
      onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onWindow("expand");
        }
        if (event.key === "Escape") void preview(false);
      },
    },
  };
}
