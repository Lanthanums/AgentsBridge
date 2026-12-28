import { createBridgeAccess } from "../../src/bridge/bridge-access.mjs";

const access = createBridgeAccess({
  get: (id) => ({ id, epoch: 1, status: "live" }),
  assertLive(collaboration, epoch) { if (!collaboration.status || collaboration.epoch !== epoch) throw new Error(); },
  workerMcpBinding: () => null,
});
const grant = access.authenticate({ authorization: "Bearer token" });
if (grant && !grant.owner) {
  grant.scope.epoch.toFixed();
  grant.scopeSignal.throwIfAborted();
  // @ts-expect-error Only the issuer can set the hop count.
  grant.scope.hop++;
  // @ts-expect-error Authentication never returns the cancellation controller.
  grant.scopeSignal.abort();
}
// @ts-expect-error A worker grant must include its epoch.
access.issue({ id: "one" }, { to: "kimi", hop: 0 });
// @ts-expect-error Host lookup accepts numeric process identity.
access.bindProcess({ pid: "1", agent: "dsh" }, "http://localhost");
