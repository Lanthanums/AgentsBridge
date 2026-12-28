import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

// Both maintenance commands must operate from a relocated, isolated tree.
// Copy just the executable inputs. The real MCP server must remain absent.
export function stageMeshInstaller(root, entry) {
  for (const file of [
    entry, "integration/shared.mjs", "native/process-tree.mjs", "src/bridge/discover.mjs",
    "src/bridge/entrypoint.mjs", "src/bridge/system-errors.mjs", "src/bridge/json-object.mjs",
    "src/bridge/file-publication.mjs", "src/bridge/publication-recovery.mjs", "src/bridge/content-digest.mjs",
  ]) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(new URL("../../" + file, import.meta.url), target);
  }
}
