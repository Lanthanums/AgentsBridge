import { asError, isAbortError, observeSafely } from "./system-errors.mjs";
import { decodeRpcRequest, encodeRpcResult } from "./rpc-protocol.mjs";
import { addAbortListener } from "node:events";

const MAX_REQUEST_BYTES = 65536;

/**
 * @param {import("node:http").IncomingMessage} request
 * @param {AbortSignal} signal
 * @returns {Promise<ReturnType<typeof decodeRpcRequest>>}
 */
function readRpcBody(request, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let bytes = 0;
    const detach = () => {
      request.off("readable", onReadable);
      request.off("end", onEnd);
      request.off("error", fail);
      request.off("close", onClose);
      cancellation[Symbol.dispose]();
    };
    /** @param {unknown} reason */
    const fail = (reason) => {
      detach();
      reject(reason);
    };
    const onReadable = () => {
      for (let chunk; (chunk = request.read()) !== null;) {
        bytes += chunk.length;
        if (bytes > MAX_REQUEST_BYTES) {
          fail(new Error("REQUEST_TOO_LARGE"));
          return;
        }
        chunks.push(chunk);
      }
    };
    const onEnd = () => {
      detach();
      try {
        resolve(decodeRpcRequest(Buffer.concat(chunks, bytes)));
      } catch (error) {
        reject(error);
      }
    };
    const onClose = () => fail(new Error("RPC_REQUEST_CLOSED"));
    // Stop consuming the request and leave its socket open for the error response.
    const cancellation = addAbortListener(signal, () => fail(signal.reason));
    request.on("readable", onReadable);
    request.once("end", onEnd);
    request.once("error", fail);
    request.once("close", onClose);
  });
}

/**
 * @template Scope
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 * @param {{
 *   rpc: (method: string, params: object, scope: Scope, options: {signal: AbortSignal}) => unknown,
 *   scope: Scope, scopeSignal?: AbortSignal, audit: (error: Error) => void,
 *   shutdownSignal: AbortSignal
 * }} options
 */
export async function handleRpcHttp(request, response, { rpc, scope, scopeSignal, audit, shutdownSignal }) {
  /** @type {import("node:http").OutgoingHttpHeaders} */
  const headers = { "Content-Type": "application/json" };
  const connection = new AbortController();
  const cancel = () => connection.abort();
  response.once("close", cancel);
  const intakeSignals = [shutdownSignal, connection.signal];
  if (scopeSignal) intakeSignals.push(scopeSignal);
  const intake = AbortSignal.any(intakeSignals);
  let payload;
  let status = 200;
  let admitted = false;
  try {
    const input = await readRpcBody(request, intake);
    intake.throwIfAborted();
    admitted = true;
    const result = await rpc(input.method, input.params, scope, { signal: connection.signal });
    payload = encodeRpcResult(result);
  } catch (reason) {
    if (connection.signal.aborted && (!admitted || isAbortError(reason))) return;
    if (!admitted && scopeSignal?.aborted && reason === scopeSignal.reason) {
      status = 403;
    } else {
      const error = asError(reason, "RPC_FAILED");
      status = 400;
      payload = JSON.stringify({ error: error.message });
      observeSafely(() => audit(error));
    }
    if (!request.complete) headers.Connection = "close";
  } finally {
    response.off("close", cancel);
  }
  if (shutdownSignal.aborted) headers.Connection = "close";
  if (!response.destroyed) response.writeHead(status, headers).end(payload);
}
