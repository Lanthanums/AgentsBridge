import { isDirectRun } from "../../src/bridge/entrypoint.mjs";
import { pipeConnectionState } from "../../src/bridge/local-pipe.mjs";
import { dataHome, endpointFileFor, uiPipeFor } from "../../src/bridge/paths.mjs";

uiPipeFor(dataHome);
endpointFileFor(dataHome);
isDirectRun(import.meta);
const state = pipeConnectionState(new Error("no platform code"));
// @ts-expect-error The caller must handle other system errors separately.
state.toUpperCase();
// @ts-expect-error A pipe must be derived from the configured directory string.
uiPipeFor(new URL("file:///tmp"));
// @ts-expect-error The legacy entry check needs the module URL.
isDirectRun({ main: true });

// The launcher receives only the dismissal index and its lifetime.
const { uiLauncher } = await import("../../src/bridge/ui-launcher.mjs");
const launch = uiLauncher({ home: dataHome, uiClosed: () => false }, { lifetime: AbortSignal.timeout(1) });
launch.closed("dismissed");
// @ts-expect-error Closed collaboration history is not exposed by the launcher.
launch.closed("dismissed").clear();
// @ts-expect-error Selecting a window needs a collaboration identity.
launch({ epoch: 2 });
// @ts-expect-error A shutdown controller cannot be passed to the launcher.
uiLauncher({ home: dataHome, uiClosed: () => false }, { lifetime: new AbortController() });
