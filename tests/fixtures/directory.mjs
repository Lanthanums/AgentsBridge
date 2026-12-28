import { after } from "node:test";
import { createArtifactStage } from "../../scripts/artifact-files.mjs";
import { createTemporaryDirectory } from "../../scripts/temporary-directory.mjs";

// A test's own after hooks close journals, restore mocks and stop processes.
// The file-level hook runs after those resources have been released.
const directories = new DisposableStack();
after(() => directories.dispose());

export function fixtureDirectory(prefix, parent) {
  const directory = createTemporaryDirectory(prefix, { parent });
  directories.defer(directory.remove);
  return directory.path;
}

export function fixtureArtifactStage() {
  return createArtifactStage(fixtureDirectory("ab-artifact-stage-"));
}
