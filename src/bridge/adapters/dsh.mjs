/** @param {Pick<import("../process.mjs").Rpc, "request">} rpc @param {string} sessionId */
export function requestDshIdentity(rpc, sessionId) {
  // No task window is open. The adapter denies tool requests and drops replayed text.
  return rpc.request(
    "session/prompt",
    {
      sessionId,
      prompt: [
        {
          type: "text",
          text: "Transport identity verification only. Reply exactly SESSION_ID_CHECK. Do not use tools, delegate, or perform any other work.",
        },
      ],
    },
    60000,
  );
}
