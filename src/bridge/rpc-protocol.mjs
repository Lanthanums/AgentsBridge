import { redactTokens } from "./system-errors.mjs";
import { isJsonObject } from "./json-object.mjs";

/** @param {unknown} value @returns {Record<string, unknown>} */
export function rpcParameters(value) {
  if (value == null) return {};
  if (!isJsonObject(value)) throw new Error("INVALID_RPC_PARAMS");
  return value;
}

/** @param {Buffer} body */
export function decodeRpcRequest(body) {
  /** @type {unknown} */
  const input = JSON.parse(body.toString("utf8"));
  if (!isJsonObject(input) || typeof input.method !== "string")
    throw new Error("INVALID_RPC_REQUEST");
  return { method: input.method, params: rpcParameters(input.params) };
}

/** @param {unknown} result */
export function encodeRpcResult(result) {
  const payload = JSON.stringify({ result });
  // JSON omits undefined and values whose toJSON returns undefined.
  if (payload === "{}") throw new Error("INVALID_RPC_RESPONSE");
  return payload;
}

/**
 * An HTTP error may have no body. A success must explicitly carry a result,
 * even when its value is null (in particular, an unmanaged process lookup).
 * @param {string} payload
 * @param {{ ok: boolean, status: number }} response
 * @param {string} token
 * @returns {unknown}
 */
export function decodeRpcResult(payload, { ok, status }, token) {
  const fallback = ok ? "INVALID_RPC_RESPONSE" : `HTTP ${status}`;
  /** @type {unknown} */
  let body;
  try {
    body = JSON.parse(payload);
  } catch {
    throw new Error(fallback);
  }
  if (!isJsonObject(body)) throw new Error(fallback);
  if (typeof body.error === "string" && body.error) throw new Error(redactTokens(body.error, token));
  if (!ok || body.error != null || !Object.hasOwn(body, "result")) throw new Error(fallback);
  return body.result;
}
