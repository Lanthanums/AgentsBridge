import { randomInt } from "node:crypto";
import { once } from "node:events";
import { hasErrorCode } from "./system-errors.mjs";

export const loopback = "127.0.0.1";
const firstDynamicPort = 49152;
export const maxTcpPort = 65535;
const automaticPortAttempts = 16;

// System-assigned ports can fall in a range that Fetch will not contact.
// Ask for a bounded number of dynamic ports and return the actual address.
/** @param {import("node:http").Server} server @param {number} [port] */
export async function listenLoopback(server, port = 0) {
  const automatic = port === 0;
  for (let attempt = 1; ; attempt++) {
    const candidate = automatic ? randomInt(firstDynamicPort, maxTcpPort + 1) : port;
    try {
      server.listen(candidate, loopback);
      await once(server, "listening");
      const bound = server.address();
      if (!bound || typeof bound === "string" || bound.address !== loopback || bound.port !== candidate)
        throw new Error("BRIDGE_ADDRESS_UNAVAILABLE");
      return `http://${loopback}:${bound.port}`;
    } catch (error) {
      if (
        !automatic || server.listening ||
        attempt === automaticPortAttempts ||
        !hasErrorCode(error, "EADDRINUSE", "EACCES")
      )
        throw error;
    }
  }
}
