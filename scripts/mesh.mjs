import { ensureBridge } from "../src/bridge/client.mjs";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { streamCursor } from "../src/bridge/event-stream-protocol.mjs";
import { rpcParameters } from "../src/bridge/rpc-protocol.mjs";

// A handshake can start or reload a service. Validate the command first.
if (isDirectRun(import.meta)) {
  const [method = "snapshot", json = "{}", ...extra] = process.argv.slice(2);
  if (extra.length || !method.trim() || method.startsWith("-"))
    throw new Error("INVALID_MESH_ARGUMENTS: expected [method [JSON object]]");
  let input;
  try {
    input = /** @type {unknown} */ (JSON.parse(json));
  } catch {
    throw new Error("INVALID_RPC_PARAMS");
  }
  const params = rpcParameters(input);
  if (method === "subscribe") {
    if (input == null) throw new Error("INVALID_RPC_PARAMS");
    const after = streamCursor(params.after);
    if (after === undefined) throw new Error("INVALID_EVENT_CURSOR");
    const { collab_id } = params;
    if (collab_id != null && typeof collab_id !== "string") throw new Error("INVALID_SUBSCRIPTION_SCOPE");
    const { subscribe } = await ensureBridge();
    await subscribe(after, (event) => process.stdout.write(JSON.stringify(event) + "\n"), { collab_id });
  } else {
    const { call } = await ensureBridge();
    console.log(JSON.stringify(await call(method, params), null, 2));
  }
}
