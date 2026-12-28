import { childEnvironment, desktopEnvironment, workerEnvironment } from "../../src/bridge/launch-environment.mjs";
import { measureScenario } from "../../scripts/benchmark-sampling.mjs";
import { launch, killTree, Rpc } from "../../src/bridge/process.mjs";
import { processAncestors, processPresence } from "../../native/process-tree.mjs";

const state: "running" | "exited" | "unknown" = processPresence(process.pid);
// @ts-expect-error Ambiguous process presence cannot be used as an exit flag.
const exited: boolean = state;
void exited;
processAncestors(process.pid);
// @ts-expect-error A CLI pid marker needs validation before ancestry lookup.
processAncestors("123");
// @ts-expect-error An ancestry snapshot requires a numeric parent pid.
processAncestors(123, { snapshot: async () => [{ ProcessId: 123 }] });

const spec = { command: process.execPath, args: ["--version"] } as const;
const worker = launch(spec, [], { env: { EXAMPLE: "1" }, onLine(line) { line.toUpperCase(); } });
await killTree(worker, { requireWindowsTree: true });
await killTree(undefined);
const rpc = new Rpc(spec, [], { cwd: "." });
await rpc.destroy();
// @ts-expect-error Discovery can return an unavailable executable.
launch({ available: false, command: null }, []);
// @ts-expect-error Environment values passed to a worker must be strings.
new Rpc(spec, [], { env: { EXAMPLE: false } });
// @ts-expect-error A PID alone does not prove ownership of a child.
killTree(123);
// @ts-expect-error A host cannot opt out of native containment.
launch(spec, [], { detached: true });

const measured = await measureScenario(async (roots) => {
  roots.add(process.pid);
  // @ts-expect-error A PID from text must be validated first.
  roots.add("123");
  return [{ latency: 7 }];
});
measured.latencies_ms[0]?.latency.toFixed();
// @ts-expect-error The caller's row type is preserved.
measured.latencies_ms[0]?.unreported;
// @ts-expect-error A sampler needs native process identities in its snapshot.
await measureScenario(async () => [], { snapshot: async () => [{ ProcessId: 7 }] });

const overrides = { DROP: undefined, KEEP: "1" };
const normalized: Record<string, string>[] = [
  childEnvironment(overrides), desktopEnvironment("fixture"), workerEnvironment(overrides),
];
void normalized;
// @ts-expect-error Only input layers accept deletion markers.
childEnvironment().LATE_DROP = undefined;
// @ts-expect-error Missing names still require a presence check after normalization.
desktopEnvironment("home").MAYBE.toUpperCase();
