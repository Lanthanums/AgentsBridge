import { join } from "node:path";
import { projectRoot } from "../src/bridge/discover.mjs";

export const cliProbeOutput = join(projectRoot, "outputs/cli-probes");
export const cliProbeWorkspace = join(projectRoot, "private/probe-workspace");
