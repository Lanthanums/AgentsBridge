import { addAbortListener } from "node:events";
import net from "node:net";
import { errorCode, observeSafely } from "./system-errors.mjs";

const probeTimeoutMs = 500;
const desktopProbe = "ping\n";
const desktopReady = "ok\n";

/** @param {NodeJS.ErrnoException} error */
export function pipeConnectionState(error) {
  switch (error.code) {
    case "ENOENT":
    case "ECONNREFUSED":
      return "absent";
    case "ECONNRESET":
    case "EPIPE":
      return "unknown";
    case "EBUSY":
      return "busy";
    default:
      return undefined;
  }
}

/** @typedef {"ready" | "occupied" | "unknown" | "absent"} ProbeState */
/**
 * @param {string} uiPipe
 * @param {AbortSignal} signal
 * @returns {Promise<ProbeState>}
 */
export function probeDesktop(uiPipe, signal) {
  if (signal.aborted) return Promise.resolve("unknown");
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(uiPipe);
    let reply = "";
    let connected = false;
    let settled = false;
    /** @param {ProbeState | Error} outcome */
    function finish(outcome) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      interrupted[Symbol.dispose]();
      socket.destroy();
      if (typeof outcome === "string") resolve(outcome);
      else reject(outcome);
    }
    const unavailable = () => finish(connected ? "occupied" : "unknown");
    const timer = setTimeout(unavailable, probeTimeoutMs);
    const interrupted = addAbortListener(signal, unavailable);
    socket.once("connect", () => {
      if (settled) return;
      connected = true;
      socket.write(desktopProbe);
    });
    socket.on("data", (chunk) => {
      reply += chunk.toString("utf8");
      if (reply === desktopReady) finish("ready");
      else if (!desktopReady.startsWith(reply)) unavailable();
    });
    socket.once("error", (error) => {
      if (connected) return unavailable();
      const state = pipeConnectionState(error);
      if (state === "unknown" || state === "busy") unavailable();
      else if (state === "absent") finish("absent");
      else finish(error);
    });
    socket.once("close", unavailable);
  });
}

// A connected but closing window is still occupied. Keep the listener until
// app quit so that its successor cannot race the Electron single-instance lock.
/** @param {string} path @param {() => boolean} ready */
export function serveDesktopProbes(path, ready) {
  /** @type {Set<import("node:net").Socket>} */
  const peers = new Set();
  let closed = false;
  const server = net.createServer((socket) => {
    socket.on("error", () => socket.destroy());
    if (closed) {
      socket.destroy();
      return;
    }
    peers.add(socket);
    const timer = setTimeout(() => socket.destroy(), probeTimeoutMs).unref();
    socket.once("close", () => {
      clearTimeout(timer);
      peers.delete(socket);
    });
    // Preserve the existing response on the first data chunk.
    socket.once("data", () => {
      if (!closed && ready()) socket.end(desktopReady);
      else socket.end();
    });
  });
  server.on("error", (error) => {
    observeSafely(() => console.warn("DESKTOP_PIPE_FAILED", errorCode(error) ?? "unknown"));
  });
  server.listen(path);
  return () => {
    if (closed) return;
    closed = true;
    server.close();
    for (const peer of peers) peer.destroy();
  };
}
