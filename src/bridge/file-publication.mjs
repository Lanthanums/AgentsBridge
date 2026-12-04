import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export function publishFile(
  path,
  content,
  pendingName = `${basename(path)}.${randomUUID()}.tmp`,
  { beforeReplace, mode } = {},
) {
  if (
    !pendingName ||
    basename(pendingName) !== pendingName ||
    pendingName === basename(path)
  )
    throw new Error("Publication requires a separate sibling staging file");
  const pending = join(dirname(path), pendingName);
  // Open exclusively before taking responsibility for cleanup.
  const fd = openSync(pending, "wx", mode);
  try {
    let failure;
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } catch (error) {
      failure = error;
    }
    try {
      closeSync(fd);
    } catch (error) {
      failure ??= error;
    }
    if (failure) throw failure;
    beforeReplace?.();
    renameSync(pending, path);
  } catch (error) {
    try {
      unlinkSync(pending);
    } catch {}
    throw error;
  }
}
