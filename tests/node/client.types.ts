import { callEndpoint, ensureBridge, endpoint } from "../../src/bridge/client.mjs";

const local = await ensureBridge();
const read = local.call("ping", {}, { signal: AbortSignal.timeout(10) });
local.subscribe(0, (event) => event.seq, { collab_id: "topic" });
callEndpoint(endpoint(), "snapshot");
const binding = await local.scopeForProcess("dsh");
if (binding) {
  callEndpoint(binding, "progress", { collab_id: binding.collab_id, epoch: binding.epoch });
  binding.delegate_depth?.toFixed();
  // @ts-expect-error An older grant may not report the delegation depth.
  binding.delegate_depth.toFixed();
}
// @ts-expect-error No owner fallback until the caller has handled the unbound result.
callEndpoint(binding, "snapshot");
// @ts-expect-error A dynamic reply is untrusted until its method has been identified.
(await read).build_id;
// @ts-expect-error Scoped calls need both address and token.
callEndpoint({ url: "http://localhost" }, "ping");
// @ts-expect-error Call cancellation is explicit, never a raw duration.
local.call("ping", {}, { signal: 10 });
// @ts-expect-error Binding a verified bridge retains the subscription signature.
local.subscribe("0", () => {});
// @ts-expect-error No implicit string conversion of method names.
local.call(2);
