import { isJsonObject } from "../../src/bridge/json-object.mjs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleRpcHttp } from "../../src/bridge/rpc-http.mjs";

declare const request: IncomingMessage;
declare const response: ServerResponse;
const shutdownSignal = new AbortController().signal;
const options = {
  shutdownSignal,
  scope: { collab_id: "one", epoch: 2 },
  audit(error: Error) { return error.message; },
};

handleRpcHttp(request, response, {
  ...options,
  rpc(method, params, scope, { signal }) {
    signal.throwIfAborted();
    method.toUpperCase();
    // @ts-expect-error A method string is not proof of a registered operation.
    method satisfies keyof import("../../src/bridge/bridge-rpc.mjs").RpcRequests;
    // @ts-expect-error Request fields belong to the method after dispatch.
    params.task_id;
    // @ts-expect-error An admitted handler only gets a signal.
    signal.abort();
    return scope.epoch;
  },
});
// @ts-expect-error Shutdown must be observable before the request is admitted.
handleRpcHttp(request, response, { scope: undefined, audit() {}, rpc() {} });

declare const raw: unknown;
if (isJsonObject(raw)) {
  // @ts-expect-error Object shape alone does not validate a method name.
  raw.method.toUpperCase();
  if (typeof raw.method === "string") raw.method.toUpperCase();
}
