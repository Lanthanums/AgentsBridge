import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { publishFile } from "#bridge/file-publication.mjs";
import { floaterSize, noteSize } from "./window.mjs";

const layoutVersion = 4;
const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function restoreBounds(value, size) {
  if (!isRecord(value)) return null;
  const bounds = { ...value };
  for (const coordinate of ["x", "y"])
    if (!Number.isFinite(bounds[coordinate])) delete bounds[coordinate];
  for (const dimension of ["width", "height"])
    if (!Number.isFinite(bounds[dimension]))
      bounds[dimension] = size[dimension];
  return Object.freeze(bounds);
}

function readProfileFile(path) {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

export function openWindowProfile(home) {
  const path = join(home, "window.json");
  mkdirSync(home, { recursive: true });
  let persisted = readProfileFile(path);
  let stored;
  try {
    stored = JSON.parse(persisted?.toString("utf8"));
  } catch {}
  if (!isRecord(stored)) stored = {};
  const legacy = stored.layoutVersion !== layoutVersion;
  const normal = restoreBounds(stored.normal, noteSize);
  const floater = restoreBounds(stored.floater, floaterSize);
  const { dockY, floating, docked, ...fields } = stored;
  let state = Object.freeze({
    ...fields,
    ...(Object.hasOwn(stored, "normal") && { normal }),
    ...(Number.isFinite(dockY) && { dockY }),
    ...(typeof floating === "boolean" && { floating }),
    ...(typeof docked === "boolean" && { docked }),
    floater:
      legacy && floater
        ? Object.freeze({ ...floater, ...floaterSize })
        : floater,
    layoutVersion,
  });

  return {
    get state() {
      return state;
    },
    commit(bounds, { floating, docked }) {
      const geometry = Object.freeze({ ...bounds });
      const modeState = !floating
        ? { normal: geometry }
        : docked
          ? { dockY: bounds.y }
          : { floater: geometry };
      const next = Object.freeze({ ...state, ...modeState, floating, docked });
      const content = Buffer.from(JSON.stringify(next, null, 2));
      if (persisted?.equals(content) && readProfileFile(path)?.equals(content)) return;
      publishFile(path, content);
      persisted = content;
      state = next;
    },
  };
}
