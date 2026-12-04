import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { get } from "node:http";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const listenerTimeoutMs = 30000;

export function desktopDebugEndpoint(endpoint, port) {
  const prefix = `ws://127.0.0.1:${port}/`;
  const route = typeof endpoint === "string" && endpoint.startsWith(prefix)
    ? endpoint.slice(prefix.length)
    : null;
  assert.ok(
    route && /^devtools\/browser\/[\da-f-]+/i.exec(route)?.[0] === route,
    "Invalid DevTools endpoint from the desktop fixture",
  );
  return endpoint;
}

async function loopbackListeners(field, value, signal = AbortSignal.timeout(listenerTimeoutMs)) {
  assert.ok(Number.isSafeInteger(value) && value > 0, "Invalid desktop listener lookup");
  // MSFT_NetTCPConnection state 2 means Listen.
  const filter = `LocalAddress = '127.0.0.1' AND State = 2 AND ${field} = ${value}`;
  const command = `Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter "${filter}" -ErrorAction Stop | Select-Object LocalPort,OwningProcess | ConvertTo-Json -Compress`;
  const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    windowsHide: true, signal,
  });
  return [].concat(JSON.parse(stdout.trim() || "[]"));
}

export async function readDesktopDebugEndpoint(pid, signal = AbortSignal.timeout(listenerTimeoutMs)) {
  let port;
  while (port === undefined) {
    signal.throwIfAborted();
    const listeners = await loopbackListeners("OwningProcess", pid, signal);
    assert.ok(listeners.length <= 1, "The desktop process owns multiple loopback listeners");
    port = listeners[0]?.LocalPort;
    if (port === undefined) await delay(80, undefined, { signal });
  }
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, "Invalid desktop DevTools port");
  try {
    // Chromium can select a local port that Fetch rejects.
    const response = await new Promise((resolve, reject) => {
      get({ hostname: "127.0.0.1", port, path: "/json/version", agent: false, signal }, resolve)
        .once("error", reject)
        .once("upgrade", (response, socket) => {
          socket.destroy();
          resolve(response);
        });
    });
    const status = response.statusCode;
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new Error(`The desktop DevTools endpoint returned HTTP ${status}`);
    }
    const { webSocketDebuggerUrl } = await json(response);
    return desktopDebugEndpoint(webSocketDebuggerUrl, port);
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
}

export async function readDesktopDebugOwner(endpoint) {
  const { hostname, port } = new URL(endpoint);
  assert.equal(hostname, "127.0.0.1", "Desktop DevTools must listen on loopback");
  const portNumber = Number(port);
  assert.ok(Number.isSafeInteger(portNumber) && portNumber > 0, "Invalid desktop DevTools port");
  const listeners = await loopbackListeners("LocalPort", portNumber);
  assert.equal(listeners.length, 1, "The DevTools endpoint has no unique listener");
  const owner = listeners[0].OwningProcess;
  assert.ok(Number.isSafeInteger(owner) && owner > 0, "The DevTools endpoint has no unique listener");
  return owner;
}

export function verifyDesktopDebugOwner(ownerPid, childPid, observed) {
  observed.browser_pid = ownerPid;
  assert.ok(Number.isSafeInteger(childPid) && childPid > 0, "Invalid desktop fixture PID");
  assert.equal(observed.browser_pid, childPid, "The DevTools browser was not launched by this desktop fixture");
}

export function desktopVersionsFromCdp(userAgent) {
  const version = userAgent.match(/\s[^\s/]+\/([^\s]+) Chrome\//)?.[1];
  const electron = userAgent.match(/\bElectron\/([^\s]+)/)?.[1];
  assert.ok(version && electron, "The DevTools browser did not identify an Electron app");
  return { version, electron };
}
