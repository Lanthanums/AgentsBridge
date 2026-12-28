import { EventEmitter } from "node:events";

export const note = { x: 24, y: 20, width: 524, height: 502 };

export function windowFixture(settle = (target) => target) {
  let bounds = note;
  const targets = [];
  const state = { resizable: true, destroyed: false, minimized: false, minimum: [420, 480], maximum: [0, 0] };
  return Object.assign(new EventEmitter(), {
    targets,
    state,
    isDestroyed: () => state.destroyed,
    isMinimized: () => state.minimized,
    isVisible: () => !state.minimized,
    isResizable: () => state.resizable,
    getMinimumSize: () => state.minimum,
    getMaximumSize: () => state.maximum,
    getBounds: () => bounds,
    setBounds(target) {
      targets.push(target);
      bounds = settle(target, targets.length) ?? bounds;
    },
    setResizable: (value) => { state.resizable = value; },
    setMinimumSize: (...minimum) => { state.minimum = minimum; },
    setMaximumSize: (...maximum) => { state.maximum = maximum; },
  });
}
