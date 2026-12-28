import { createInterface } from "node:readline";
import { isDirectRun } from "../../src/bridge/entrypoint.mjs";

// Importing a peer gives the parent a launch spec. Only its child owns stdin.
export function defineRpcPeer(meta, scenarios) {
  if (isDirectRun(meta)) {
    const [name, input, ...args] = process.argv.slice(2);
    const receive = scenarios[name](JSON.parse(input), args);
    createInterface({ input: process.stdin }).on("line", (line) => receive(JSON.parse(line)));
  }
  return (name, input = {}) => {
    if (!Object.hasOwn(scenarios, name)) throw new Error("Unknown fixture scenario: " + name);
    return { command: process.execPath, available: true, args: [meta.filename, name, JSON.stringify(input)] };
  };
}

// Multiple frames can precede a single continuation of the waiting adapter.
export function writeFrames(...frames) {
  process.stdout.write(frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n");
}
