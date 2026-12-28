import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { freezeJson, isJsonObject } from "#bridge/json-object.mjs";
import { publishFile } from "#bridge/file-publication.mjs";
import { recoverPublication } from "#bridge/publication-recovery.mjs";
import { hasErrorCode, isWindowsRenameError, observeSafely } from "#bridge/system-errors.mjs";
import { floaterSize, noteSize } from "./window.mjs";

/**
 * @typedef {import("./window.mjs").Bounds} Bounds
 * @typedef {import("./window.mjs").Size} Size
 * @typedef {Readonly<Partial<Bounds> & Size>} SavedBounds
 * @typedef {Required<Pick<import("./renderer-api").WindowMetadata, "floating" | "docked">>} SavedMode
 */
const layoutVersion = 4;

/** @param {unknown} value @returns {value is number} */
function finite(value) {
  return Number.isFinite(value);
}

/** @param {unknown} value @param {Size} size @returns {SavedBounds | null} */
function restoreBounds(value, size) {
  if (!isJsonObject(value)) return null;
  const bounds = { ...value };
  for (const coordinate of ["x", "y"])
    if (!finite(bounds[coordinate])) delete bounds[coordinate];
  return {
    ...bounds,
    width: finite(value.width) ? value.width : size.width,
    height: finite(value.height) ? value.height : size.height,
  };
}

/** @param {SavedBounds | null | undefined} previous @param {Bounds} bounds */
function saveBounds(previous, bounds) {
  // Preserve the original key order when carrying opaque layout extensions.
  const next = structuredClone(bounds);
  if (previous && Object.keys(previous).some((key) => !Object.hasOwn(next, key)))
    return freezeJson({ ...previous, ...next });
  return freezeJson(next);
}

/** @param {string} path */
function readProfileFile(path) {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

/** @param {string} path @param {Buffer} content @param {Buffer | null} previous */
function publishProfile(path, content, previous) {
  try {
    publishFile(path, content, undefined, { expectedPrevious: previous });
  } catch (error) {
    // A Windows reader can briefly block replacement. Restage once without
    // sleeping on the UI thread or replaying a prior mode on a later timer.
    if (!previous || !isWindowsRenameError(error, "EPERM", "EBUSY"))
      throw error;
    publishFile(path, content, undefined, { expectedPrevious: previous });
  }
}

/** @param {Buffer | null} bytes @returns {Record<string, unknown>} */
function readFields(bytes) {
  if (bytes) {
    try {
      const value = /** @type {unknown} */ (JSON.parse(bytes.toString("utf8")));
      if (isJsonObject(value)) return value;
    } catch {}
  }
  return {};
}

/** @param {string} home @param {() => unknown} [onConflict] */
export function openWindowProfile(home, onConflict = () => {}) {
  const path = join(home, "window.json");
  mkdirSync(home, { recursive: true });
  // A blocked replacement must not prevent viewing history or using Stop.
  let warned = false;
  /** @param {unknown} error */
  function warn(error) {
    if (!warned && hasErrorCode(error, "PUBLICATION_CONFLICT")) {
      warned = true;
      observeSafely(onConflict);
    }
  }
  observeSafely(() => recoverPublication(path), warn);
  let persisted = readProfileFile(path);
  const stored = readFields(persisted);
  const legacy = stored.layoutVersion !== layoutVersion;
  const normal = restoreBounds(stored.normal, noteSize);
  const floater = restoreBounds(stored.floater, floaterSize);
  const { dockY, floating, docked, ...fields } = stored;
  let state = freezeJson({
    ...fields,
    ...(Object.hasOwn(stored, "normal") && { normal }),
    ...(finite(dockY) && { dockY }),
    ...(typeof floating === "boolean" && { floating }),
    ...(typeof docked === "boolean" && { docked }),
    floater: legacy && floater ? { ...floater, ...floaterSize } : floater,
    layoutVersion,
  });

  return {
    get state() {
      return state;
    },
    /** @param {Bounds} bounds @param {SavedMode} mode */
    commit(bounds, { floating, docked }) {
      const modeState = !floating
        ? { normal: saveBounds(state.normal, bounds) }
        : docked
          ? { dockY: bounds.y }
          : { floater: saveBounds(state.floater, bounds) };
      const next = Object.freeze({ ...state, ...modeState, floating, docked });
      const content = Buffer.from(JSON.stringify(next, null, 2));
      if (persisted?.equals(content) && readProfileFile(path)?.equals(content)) return;
      try {
        publishProfile(path, content, persisted);
      } catch (error) {
        warn(error);
        throw error;
      }
      persisted = content;
      state = next;
    },
  };
}
