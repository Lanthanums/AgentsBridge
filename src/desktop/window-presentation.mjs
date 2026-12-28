/** @typedef {import("./window.mjs").WindowMode} WindowMode */

export function createWindowPresentation() {
  /** @type {WindowMode} */
  let mode = "note";
  /** @type {number | null} */
  let dockDisplayId = null;
  let preview = false;
  let hint = false;

  const isFloating = () => mode !== "note";
  const isDocked = () => mode === "docked";

  return {
    get mode() {
      return mode;
    },
    get floating() {
      return isFloating();
    },
    get docked() {
      return isDocked();
    },
    get dockDisplayId() {
      return dockDisplayId;
    },
    get dockPreview() {
      return preview;
    },
    /** @returns {Required<Pick<import("./renderer-api").WindowMetadata, "floating" | "docked" | "dockPreview" | "dockHint">>} */
    snapshot() {
      return {
        floating: isFloating(),
        docked: isDocked(),
        dockPreview: preview,
        dockHint: hint,
      };
    },
    /**
     * Commit the confirmed shape. A display-only rebind keeps the current preview.
     * @param {WindowMode} next
     * @param {number | null} [displayId]
     * @param {boolean} [showPreview]
     */
    setMode(next, displayId = null, showPreview = preview) {
      mode = next;
      dockDisplayId = isDocked() ? displayId : null;
      preview = isDocked() && showPreview;
    },
    /** @param {boolean} value */
    setDockHint(value) {
      if (hint === value) return false;
      hint = value;
      return true;
    },
  };
}
