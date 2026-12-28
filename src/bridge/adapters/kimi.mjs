// Kimi advertises the unattended mode on the opened session.
/**
 * @param {Pick<import("../process.mjs").Rpc, "request">} rpc
 * @param {string} sessionId
 * @param {unknown} modes
 */
export function selectKimiMode(rpc, sessionId, modes) {
  const available = /** @type {{availableModes?: unknown} | null} */ (modes)?.availableModes;
  if (Array.isArray(available) && available.some((mode) => mode?.id === "yolo"))
    return rpc.request("session/set_mode", { sessionId, modeId: "yolo" });
  return undefined;
}
