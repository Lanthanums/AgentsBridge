import { useEffect, useLayoutEffect, useRef } from "react";
import type { PresentationView } from "./use-presentation-clock";

export function motionDuration(
  property: `--motion-${string}` | "--avatar-event",
  tokens = getComputedStyle(document.documentElement),
) {
  const time = tokens.getPropertyValue(property).trim();
  return parseFloat(time) * (time.endsWith("ms") ? 1 : 1000);
}

export function motion(duration: string, curve = "enter") {
  const tokens = getComputedStyle(document.documentElement);
  return {
    duration: motionDuration(`--motion-${duration}`, tokens),
    easing: tokens.getPropertyValue(`--ease-${curve}`).trim(),
  };
}

export const reducedMotion = () =>
  matchMedia("(prefers-reduced-motion: reduce)").matches;

const sharedAnchor = "[data-shared-agent]";

function screenBox(el: Element) {
  const { x, y, width, height } = el.getBoundingClientRect();
  return { x: x + window.screenX, y: y + window.screenY, width, height };
}

function avatarStart(from: ReturnType<typeof screenBox>, to: ReturnType<typeof screenBox>, expanded: boolean) {
  const scale = Math.max(0.7, Math.min(expanded ? 1.4 : 1.12, from.width / to.width));
  // Only the graph has space for translation. In the strip and dock the
  // same movement crosses the text or the edge of the native window.
  if (!expanded) return `scale(${scale})`;
  const dx = from.x + from.width / 2 - to.x - to.width / 2;
  const dy = from.y + from.height / 2 - to.y - to.height / 2;
  const limit = (value: number, max: number) => Math.max(-max, Math.min(max, value));
  return `translate(${limit(dx, 36)}px, ${limit(dy, 22)}px) scale(${scale})`;
}

export function useViewMotion(
  view: PresentationView,
  transitioning: boolean | undefined,
  revision = 0,
) {
  useEffect(() => {
    document.body.classList.toggle("window-transitioning", Boolean(transitioning));
    document.body.classList.toggle("compact-window", view !== "note");
  }, [transitioning, view]);

  const previous = useRef<{
    view: PresentationView;
    agent: string;
    box: ReturnType<typeof screenBox>;
  } | null>(null);
  const committed = useRef<{ view: PresentationView; revision: number } | null>(null);

  function rememberAnchor(root: ParentNode) {
    const anchor = root.querySelector<HTMLElement>(sharedAnchor);
    const agent = anchor?.dataset.sharedAgent;
    // An empty view breaks continuity even if the same agent returns later.
    previous.current = anchor && agent ? { view, agent, box: screenBox(anchor) } : null;
  }

  useLayoutEffect(() => {
    if (transitioning !== false || committed.current?.revision === revision)
      return;
    const surface = document.querySelector("#root > main");
    if (!surface) return;
    const target = surface.querySelector<HTMLElement>(sharedAnchor);
    const avatar = target?.querySelector(".agent-icon");
    const old = previous.current;
    const track = () => {
      if (surface.isConnected) rememberAnchor(surface);
    };
    const reduced = reducedMotion();
    const snap = view === "ball" && committed.current?.view !== "ball";
    const surfaceAnimation = !committed.current
      ? undefined
      : reduced
        ? surface.animate([{ opacity: 0.5 }, { opacity: 1 }], motion("fast"))
        : surface.animate(
            snap
              ? [
                  { opacity: 0.55, transform: "scale(.88,1.05)" },
                  { opacity: 1, transform: "scale(1.03,.98)", offset: 0.65 },
                  { opacity: 1, transform: "scale(1)" },
                ]
              : [
                  { opacity: 0.55, transform: "translateY(3px) scale(.985)" },
                  { opacity: 1, transform: "translateY(0) scale(1)" },
                ],
            motion("base", snap ? "spring" : "enter"),
          );
    committed.current = { view, revision };
    let shared: Animation | undefined;
    if (
      avatar &&
      target &&
      old &&
      old.view !== view &&
      old.agent === target.dataset.sharedAgent &&
      !reduced
    ) {
      shared = avatar.animate(
        [
          { transform: avatarStart(old.box, screenBox(target), view === "note") },
          { transform: "translate(0, 0) scale(1)" },
        ],
        motion("slow", "spring"),
      );
    }
    const resize = new ResizeObserver(track);
    resize.observe(surface);
    if (target) resize.observe(target);
    document.addEventListener("scroll", track, true);
    return () => {
      resize.disconnect();
      document.removeEventListener("scroll", track, true);
      surfaceAnimation?.cancel();
      shared?.cancel();
    };
    // Mode metadata can arrive before the native geometry commits.
  }, [transitioning, revision]);

  // Sample after each committed render, including agent changes without a transition.
  useLayoutEffect(() => {
    if (transitioning || committed.current?.view !== view) return;
    rememberAnchor(document);
  });
}
