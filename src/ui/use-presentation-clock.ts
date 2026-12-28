import { useEffect, useState } from "react";
import { journalTime } from "./presentation.ts";
import type { CollaborationView, NoteModel } from "./note-model";

type Activity = {
  active: boolean;
  terminal: boolean;
  hasDelivery: boolean;
  longAt?: number;
};
type WindowState = CollaborationView["meta"];

function isVisible() {
  return !document.hidden && !document.documentElement.hasAttribute("data-native-hidden");
}

export function presentationSchedule(
  meta: WindowState,
  visible: boolean,
  { active, terminal, hasDelivery, longAt }: Activity,
) {
  const view = meta.floating ? (meta.docked ? "ball" : "floater") : "note";
  const live = visible && !meta.transitioning &&
    (view !== "ball" || Boolean(meta.dockPreview || meta.dragging));
  const running = visible && !meta.replay;
  // The note still shows relative delivery times after a round ends.
  const interval = running && live && !terminal && active
    ? 1000
    : running && view === "note" && hasDelivery ? 60000 : undefined;
  const wakeAt = running && !terminal && view === "ball" && !live && Number.isFinite(longAt)
    ? longAt : undefined;
  return { view, live, interval, wakeAt } as const;
}

export type PresentationView = ReturnType<typeof presentationSchedule>["view"];

export function usePresentationClock(
  meta: WindowState,
  eventTime: NoteModel["time"],
  activity: Activity,
  suspend: () => void,
) {
  const [wallTime, setTime] = useState(Date.now);
  const [visible, setVisible] = useState(isVisible);
  const { view, live, interval, wakeAt } = presentationSchedule(meta, visible, activity);

  useEffect(() => {
    const visibility = () => {
      const shown = isVisible();
      setVisible(shown);
      if (shown) setTime(Date.now());
      else if (document.documentElement.hasAttribute("data-native-hidden")) suspend();
    };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("agentsbridge-visibilitychange", visibility);
    setVisible(isVisible());
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("agentsbridge-visibilitychange", visibility);
    };
  }, [suspend]);

  useEffect(() => {
    const tick = () => setTime(Date.now());
    if (interval !== undefined) {
      tick();
      const timer = setInterval(tick, interval);
      return () => clearInterval(timer);
    }
    if (wakeAt !== undefined) {
      const timer = setTimeout(tick, Math.max(0, wakeAt - Date.now()));
      return () => clearTimeout(timer);
    }
    return;
  }, [interval, wakeAt]);

  const recorded = meta.replay ? journalTime(eventTime) : NaN;
  const time = Number.isFinite(recorded) ? recorded : wallTime;
  return { time, view, visible, livePresentation: live };
}
