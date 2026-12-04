import { addAbortListener } from "node:events";

const MAX_REQUEST_BYTES = 65536;

function readRpcBody(request, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    const finish = (error, value) => {
      request.off("readable", onReadable);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("close", onClose);
      cancellation[Symbol.dispose]();
      if (error) reject(error);
      else resolve(value);
    };
    const onReadable = () => {
      for (let chunk; (chunk = request.read()) !== null;) {
        bytes += chunk.length;
        if (bytes > MAX_REQUEST_BYTES) {
          finish(new Error("REQUEST_TOO_LARGE"));
          return;
        }
        chunks.push(chunk);
      }
    };
    const onEnd = () => {
      try {
        finish(null, JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")));
      } catch (error) {
        finish(error);
      }
    };
    const onError = (error) => finish(error);
    const onClose = () => finish(new Error("RPC_REQUEST_CLOSED"));
    // Stop consuming the request and leave its socket open for the error response.
    const cancellation = addAbortListener(signal, () => finish(signal.reason));
    request.on("readable", onReadable);
    request.once("end", onEnd);
    request.once("error", onError);
    request.once("close", onClose);
  });
}

export async function handleRpcHttp(request, response, { rpc, scope, scopeSignal, audit, shutdownSignal }) {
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
    const result = await rpc(input.method, input.params || {}, scope, { signal: connection.signal });
    payload = JSON.stringify({ result });
  } catch (error) {
    if (connection.signal.aborted && (!admitted || error.name === "AbortError")) return;
    if (!admitted && scopeSignal?.aborted && error === scopeSignal.reason) {
      status = 403;
    } else {
      audit(error);
      status = 400;
      payload = JSON.stringify({ error: error.message });
    }
    if (!request.complete) headers.Connection = "close";
  } finally {
    response.off("close", cancel);
  }
  if (shutdownSignal.aborted) headers.Connection = "close";
  if (!response.destroyed) response.writeHead(status, headers).end(payload);
}
