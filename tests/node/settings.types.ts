import { adapterCapabilities, hardTimeouts, isWorkerKind, workerKinds } from "../../src/bridge/agents.mjs";
import { loadConfig, schedulerDefaults } from "../../src/bridge/config.mjs";

declare const actor: unknown;
const config = loadConfig("profile");
if (isWorkerKind(actor)) (config.hardMs ?? hardTimeouts)[actor].toFixed();
for (const worker of workerKinds) hardTimeouts[worker].toFixed();
(config.queueLimit ?? schedulerDefaults.queueLimit).toFixed();
// @ts-expect-error An omitted scheduler setting inherits its default at engine startup.
config.queueTimeoutMs.toFixed();
// @ts-expect-error Settings are keyed by active workers, even for older config files.
config.hardMs?.gemini;
// @ts-expect-error Defaults cannot be changed by one collaboration.
schedulerDefaults.quietMs = 100;
// @ts-expect-error A typo must not fall through to a string index signature.
schedulerDefaults.queueTimeout;

const isolated = adapterCapabilities("cursor");
isolated.probed = true;
// @ts-expect-error Discovery alone does not register a worker.
adapterCapabilities("claude");
// @ts-expect-error An adapter declares one supported interrupt strategy.
isolated.interrupt = "signal";
