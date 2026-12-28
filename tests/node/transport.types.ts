import { JsonlRpc } from "../../src/bridge/process-transport.mjs";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

declare const child: ChildProcessWithoutNullStreams;
const rpc = new JsonlRpc(child, { strictJson: true });
const response = await rpc.request("request", {}, 5000, {
  onResponse(frame) { if (frame.error) throw new Error("unavailable"); },
});
rpc.on("dead", (error) => error.message.toLowerCase());
rpc.on("request", (request) => rpc.respond(request.id, { result: null }));
rpc.on("notification", (notification) => {
  notification.method.toLowerCase();
  // @ts-expect-error Notifications have no request identifier.
  rpc.respond(notification.id, { result: null });
});
// @ts-expect-error Inbound requests and notifications cannot share a message event.
rpc.on("message", () => {});
// @ts-expect-error Incoming requests must include the native request id.
rpc.emit("request", { method: "command" });
// @ts-expect-error Notifications do not carry a request identifier, including zero.
rpc.emit("notification", { method: "command", id: 0 });
await rpc.notify("delivered", { count: 1 });
// @ts-expect-error An RPC result is untrusted until the provider interprets it.
response.model;
// @ts-expect-error Response envelopes must include a result or an error.
rpc.respond(1, {});
// @ts-expect-error A native response cannot report both success and failure.
rpc.respond("id", { result: null, error: { message: "failure" } });
// @ts-expect-error Invalid request time limits must be caught at the caller.
rpc.request("example", {}, "100");
// @ts-expect-error Native events expose an Error when the transport dies.
rpc.on("dead", (event: string) => event.trim());
// @ts-expect-error A transport only accepts a process with all three pipes.
new JsonlRpc({ stdin: child.stdin, stdout: child.stdout });

// @ts-expect-error A consumer cannot delete another request's timer.
rpc.pending.clear();
// @ts-expect-error Registration owns the monotonic request sequence.
rpc.next = 4;

// @ts-expect-error Stream binding and native retirement must target the same child.
rpc.child = child;
