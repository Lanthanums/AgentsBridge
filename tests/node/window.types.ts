import { createNativeDragMonitor } from "../../src/desktop/native-drag-monitor.mjs";
import { createWindowDrag } from "../../src/desktop/window-drag.mjs";
import { createWindowGeometry } from "../../src/desktop/window-geometry.mjs";
import { openWindowProfile } from "../../src/desktop/window-profile.mjs";
import { createWindowPresentation } from "../../src/desktop/window-presentation.mjs";
import { clampBounds, dockBounds, dragPlacement, noteWindowLimits, resolveDockDisplay } from "../../src/desktop/window.mjs";

const workArea = { x: 0, y: 0, width: 1366, height: 768 };
const display = { id: 12, workArea, scaleFactor: 1.25 };
const screen = {
  getAllDisplays: () => [display],
  getDisplayNearestPoint: () => display,
  getDisplayMatching: () => display,
};
const bounds = clampBounds({ y: 30 }, [workArea], workArea);
const dock = dockBounds({ y: bounds.y }, workArea, true);
resolveDockDisplay(screen, dock, display.id).scaleFactor.toFixed();
dragPlacement(screen, true, { x: 1360, y: 40 }, dock).display.workArea.width.toFixed();
// @ts-expect-error A restored position may omit dimensions but a display work area must be complete.
clampBounds({}, [{ x: 0, y: 0 }], workArea);
// @ts-expect-error Docking always uses a vertical anchor.
dockBounds({}, workArea);
// @ts-expect-error The display id is a native number, not a stored label.
resolveDockDisplay(screen, dock, "12");
// @ts-expect-error Window constraints are shared read-only values.
noteWindowLimits.minimum[0] = 1;

const presentation = createWindowPresentation();
presentation.setMode("docked", 0, true);
presentation.snapshot().floating.valueOf();
// @ts-expect-error A collapsed dock stays in docked mode.
presentation.setMode("collapsed");
// @ts-expect-error Display identity is internal to the native window.
presentation.snapshot().dockDisplayId;
// @ts-expect-error The preview flag must be a boolean.
presentation.setMode("docked", display.id, 1);

const profile = openWindowProfile("fixture");
profile.commit(bounds, presentation.snapshot());
profile.state.normal?.x?.toFixed();
profile.state.floater?.width.toFixed();
profile.state.dockY?.toFixed();
// @ts-expect-error Saved geometry belongs to the profile, including nested positions.
if (profile.state.normal) profile.state.normal.height = 560;
// @ts-expect-error The profile persists both flags together.
profile.commit(bounds, { docked: false });
// @ts-expect-error Commits require complete native bounds, even when restoring a partial record.
profile.commit({ ...bounds, y: undefined }, presentation.snapshot());

declare const nativeWindow: import("electron").BrowserWindow;
declare const nativeScreen: import("electron").Screen;
const geometry = createWindowGeometry(nativeWindow, nativeScreen, { initialBounds: bounds });
const limits = geometry.captureLimits();
const outcome = await geometry.apply(dock, {
  mode: "docked", displayId: display.id, rollback: { mode: presentation.mode, bounds, limits },
  onConfirmed(actual) { profile.commit(actual, presentation.snapshot()); },
});
if (outcome.confirmed) {
  // @ts-expect-error Confirmed geometry never reports a rollback.
  outcome.restored;
} else {
  // @ts-expect-error Native errors have to be narrowed before use.
  outcome.error.message;
}
// @ts-expect-error Visibility notifications are the only way to suspend and resume geometry.
geometry.suspended = false;
// @ts-expect-error Limits are an owned read-only pair.
limits.minimum[0] = 30;
// @ts-expect-error A native rollback requires a location as well as a mode.
geometry.apply(dock, { mode: "floater", rollback: { mode: "note" } });
// @ts-expect-error A size limit is a width and a height.
geometry.apply(bounds, { mode: "note", limits: { ...limits, minimum: [300] } });

const input = createNativeDragMonitor({
  root: "fixture",
  onHeld() {},
  onMoved() {},
  onStats(sample) { sample.toUpperCase(); },
  onEnd(reason, held) { return held && reason.startsWith("native"); },
  onError(error) { error.message.toUpperCase(); },
});
input.start(() => ({ handle: 1n, point: bounds, threshold: 9 }));
// @ts-expect-error Window handles retain native precision.
input.start(() => ({ handle: 123, point: bounds, threshold: 9 }));
// @ts-expect-error A release reason is a string.
input.deferCancellation(1);
// @ts-expect-error The monitor alone decides who owns the movement.
input.held = false;

declare const trace: NonNullable<Parameters<typeof createWindowDrag>[0]["trace"]>;
trace({ type: "native-held" });
trace({ type: "native-stats", sample: "stats 50 100" });
// @ts-expect-error A gesture must identify whether it started docked.
trace({ type: "start", point: { x: 0, y: 0 }, bounds, dockPreview: false });
// @ts-expect-error Native statistics retain the original protocol line.
trace({ type: "native-stats", sample: 50 });
// @ts-expect-error A completion must include the outcome of motion.
trace({ type: "end", reason: "pointer-up", bounds });
const drag = createWindowDrag({
  root: "fixture",
  available: () => true,
  publish() {},
  hint(value) { presentation.setDockHint(value); },
  async place(drop) { drop?.bounds.width.toFixed(); },
  settle(confirmed) { if (confirmed) geometry.captureLimits(); },
});
drag.start(nativeWindow, nativeScreen, presentation)?.started;
(await drag.end("native-release")).moved;
// @ts-expect-error Docked drag capture needs the preview size.
drag.start(nativeWindow, nativeScreen, { docked: true });
// @ts-expect-error Only the drag controller can replace a live gesture.
drag.active = false;
// @ts-expect-error A native release reason is text.
drag.end(1);
// @ts-expect-error Receipts are private to release arbitration.
(await drag.end()).at;

type Controls = ReturnType<typeof import("../../src/desktop/window-controller.mjs").createWindowController>;
declare const controller: Controls;
const metadata: Required<import("../../src/desktop/renderer-api").WindowMetadata> = controller.snapshot();
metadata.presentationRevision.toFixed();
controller.actions.window("dock");
controller.actions.dockPreview(false);
controller.actions.dragEnd("native-blur");
// @ts-expect-error Renderers cannot invoke arbitrary host operations.
controller.actions.window("quit");
// @ts-expect-error The controller consumes decoded booleans, not wire values.
controller.actions.dockPreview("yes");
// @ts-expect-error Native geometry remains private to a window.
controller.windowGeometry.suspend();
