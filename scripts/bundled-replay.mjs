import { lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { artifactDelivered, isContentIdentity } from "../src/bridge/artifact-events.mjs";
import { commandEvents } from "../src/bridge/command-events.mjs";
import { handoffGenerated } from "../src/bridge/completion.mjs";
import { contentSha256 } from "../src/bridge/content-digest.mjs";
import { isJsonObject } from "../src/bridge/json-object.mjs";
import { replayBundle } from "../src/bridge/runtime-descriptor.mjs";
import { readBundledIndex } from "../src/desktop/replay.mjs";

// Packaging and QA use the same recording and exactly the files referenced
// by it. A directory listing could include local recordings or a pending write.
/** @param {string} root */
export function readBundledReplay(root) {
  const { directory, index } = replayBundle;
  const { bytes, events } = readBundledIndex(join(root, directory));
  const files = new Map([[`${directory}/${index}`, bytes]]);
  /** @param {string} path */
  function attachment(path) {
    const file = directory + "/" + basename(path);
    const cached = files.get(file);
    if (cached) return cached;
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
    const content = readFileSync(path);
    files.set(file, content);
    return content;
  }

  let delivered = false;
  let handoff;
  for (const { type, data } of events) {
    if (type === artifactDelivered || type === handoffGenerated) {
      const body = isContentIdentity(data) && attachment(data.path);
      if (!body || contentSha256(body) !== data.sha256)
        throw new Error(`Invalid bundled replay attachment for ${type}. Check filenames and LF line endings.`);
      if (type === artifactDelivered) delivered = true;
      else handoff = body.toString("utf8");
    }
    if (type === commandEvents.completed && isJsonObject(data) && isJsonObject(data.output_ref)) {
      const path = data.output_ref.path;
      if (typeof path !== "string" || !path || !attachment(path))
        throw new Error("Missing bundled replay command output");
    }
  }
  if (!delivered || handoff === undefined) throw new Error("Incomplete bundled replay");
  return { index, events, handoff, files: [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0) };
}
