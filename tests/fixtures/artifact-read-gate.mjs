import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

export function holdArtifactReads(t, paths) {
  const gates = new Map(paths.map((path) => [path, {
    arrived: Promise.withResolvers(), release: Promise.withResolvers(), content: readFileSync(path), held: false,
  }]));
  const open = fsPromises.open;
  const mock = t.mock.method(fsPromises, "open", async (candidate, ...args) => {
    const file = await open(candidate, ...args);
    const gate = gates.get(candidate);
    if (gate && !gate.held) {
      gate.held = true;
      file.createReadStream = ({ signal }) => {
        const stream = new PassThrough({ signal });
        gate.arrived.resolve({ stream, file });
        void gate.release.promise.then(() => {
          if (!stream.destroyed) stream.end(gate.content);
        });
        return stream;
      };
    }
    return file;
  });
  syncBuiltinESMExports();
  t.after(() => {
    for (const gate of gates.values()) gate.release.resolve();
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return new Map([...gates].map(([path, { arrived, release }]) => [path, {
    wait: () => Promise.race([
      arrived.promise,
      delay(5000, undefined, { ref: false }).then(() => assert.fail("the artifact read did not start")),
    ]),
    release: release.resolve,
  }]));
}

export function holdArtifactRead(t, path) {
  return holdArtifactReads(t, [path]).get(path);
}
