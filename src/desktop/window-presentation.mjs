export function createWindowPresentation() {
  let mode = "note";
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
    snapshot() {
      return {
        floating: isFloating(),
        docked: isDocked(),
        dockPreview: preview,
        dockHint: hint,
      };
    },
    setMode(next, displayId = null) {
      dockDisplayId = next === "docked" ? displayId : null;
      if (mode === next) return;
      mode = next;
      preview = false;
    },
    setDockPreview(value) {
      if (!isDocked() || preview === value) return false;
      preview = value;
      return true;
    },
    setDockHint(value) {
      if (hint === value) return false;
      hint = value;
      return true;
    },
  };
}
