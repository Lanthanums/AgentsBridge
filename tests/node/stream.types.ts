import { readUntilAborted } from "../../src/bridge/abortable-read.mjs";
import { createLineFramer } from "../../src/bridge/line-framing.mjs";

const { signal } = new AbortController();
const read = readUntilAborted(signal, async (active) => {
  active.throwIfAborted();
  return { seq: 23 };
}, { ms: 3000, error: new Error("deadline") });
const event: { seq: number } = await read;
void event;
// @ts-expect-error A race against cancellation cannot erase the reader's result type.
(await read).seq.trim();
// @ts-expect-error A deadline needs a duration and a reason.
readUntilAborted(signal, () => 1, { ms: 1000 });
// @ts-expect-error The callback receives an AbortSignal, not the controller.
readUntilAborted(signal, (controller: AbortController) => controller.abort());

const frame = createLineFramer({ maxBytes: 5, onOverflow() {} });
for (const line of frame.push("text\n")) line.trim();
// @ts-expect-error Stream decoding must happen before framing.
frame.push(Buffer.from("x"));
// @ts-expect-error The configured limit is a number of UTF-8 bytes.
createLineFramer({ maxBytes: "8192" });
