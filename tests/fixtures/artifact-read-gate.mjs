import { readFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { PassThrough } from "node:stream";
import { waitForStep } from "../../scripts/verification-step.mjs";
import { mockBuiltin } from "./builtin-mocks.mjs";

export function holdArtifactReads(t, paths) {
  const gates = new Map(paths.map((path) => [path, {
    arrived: Promise.withResolvers(), release: Promise.withResolvers(), content: readFileSync(path), held: false,
  }]));
  t.after(() => {
    for (const gate of gates.values()) gate.release.resolve();
  });
  const open = fsPromises.open;
  mockBuiltin(t, fsPromises, "open", async (candidate, ...args) => {
    const file = await open(candidate, ...args);
    const gate = gates.get(candidate);
    if (gate && !gate.held) {
      gate.held = true;
      file.createReadStream = ({ signal }) => {
        const stream = new PassThrough({ signal });
        gate.arrived.resolve({ stream, file, signal });
        void gate.release.promise.then(() => {
          if (!stream.destroyed) stream.end(gate.content);
        });
        return stream;
      };
    }
    return file;
  });
  return new Map([...gates].map(([path, { arrived, release }]) => [path, {
    wait: () => waitForStep(arrived.promise, "the artifact read did not start", 5000),
    release: release.resolve,
  }]));
}

export function holdArtifactRead(t, path) {
  return holdArtifactReads(t, [path]).get(path);
}
