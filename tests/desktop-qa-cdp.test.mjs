import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import {
  desktopDebugEndpoint,
  desktopVersionsFromCdp,
  readDesktopDebugEndpoint,
  readDesktopDebugOwner,
  verifyDesktopDebugOwner,
} from "../scripts/desktop-qa-cdp.mjs";

async function listen(t, handle, port = 0) {
  const server = createServer(handle);
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

for (const port of [0, 10080]) {
  test(`desktop CDP discovery reads the browser URL on ${port || "an assigned port"}`, {
    skip: process.platform !== "win32",
  }, async (t) => {
    let endpoint;
    try {
      const assigned = await listen(t, (request, response) => {
        assert.equal(request.url, "/json/version");
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ webSocketDebuggerUrl: endpoint }));
      }, port);
      endpoint = `ws://127.0.0.1:${assigned}/devtools/browser/ab`;
    } catch (error) {
      if (!port || !["EADDRINUSE", "EACCES"].includes(error.code)) throw error;
      t.skip(`Fixture port ${port} is unavailable: ${error.code}`);
      return;
    }
    assert.equal(await readDesktopDebugEndpoint(process.pid), endpoint);
    assert.equal(await readDesktopDebugOwner(endpoint), process.pid);
  });
}

test("desktop CDP discovery rejects HTTP errors, redirects, and protocol switches", {
  skip: process.platform !== "win32",
  timeout: 30000,
}, async (t) => {
  const paths = [];
  let status = 503;
  await listen(t, (request, response) => {
    paths.push(request.url);
    const headers = status === 101
      ? { Connection: "Upgrade", Upgrade: "websocket" }
      : { Location: "/redirected" };
    response.writeHead(status, headers).end();
  });
  await assert.rejects(readDesktopDebugEndpoint(process.pid), /returned HTTP 503/);
  status = 302;
  await assert.rejects(readDesktopDebugEndpoint(process.pid), /returned HTTP 302/);
  status = 101;
  await assert.rejects(readDesktopDebugEndpoint(process.pid, AbortSignal.timeout(4000)), /returned HTTP 101/);
  assert.deepEqual(paths, ["/json/version", "/json/version", "/json/version"]);
});

test("desktop CDP discovery aborts after receiving a partial response", {
  skip: process.platform !== "win32",
  timeout: 12000,
}, async (t) => {
  const controller = new AbortController();
  const partial = Promise.withResolvers();
  const closed = Promise.withResolvers();
  await listen(t, (_request, response) => {
    response.once("close", closed.resolve);
    response.write('{"webSocketDebuggerUrl":', partial.resolve);
  });
  const reason = new Error("fixture cancelled during response");
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
  const reading = readDesktopDebugEndpoint(process.pid, signal);
  const outcome = assert.rejects(reading, (error) => error === reason);

  await Promise.race([partial.promise, outcome]);
  controller.abort(reason);
  await outcome;
  await closed.promise;
});

test("desktop CDP discovery accepts only the browser endpoint on the observed loopback port", () => {
  const endpoint = "ws://127.0.0.1:13579/devtools/browser/ab";
  assert.equal(desktopDebugEndpoint(endpoint, 13579), endpoint);
  for (const url of [
    undefined,
    "ws://127.0.0.1:13580/devtools/browser/ab",
    "ws://localhost:13579/devtools/browser/ab",
    "ws://127.0.0.1:13579/devtools/page/ab",
    "ws://127.0.0.1:13579/devtools/browser/ab trailing",
    "ws://127.0.0.1:13579/devtools/browser/ab\n",
  ]) {
    assert.throws(() => desktopDebugEndpoint(url, 13579), /Invalid DevTools endpoint/);
  }
});

test("desktop CDP discovery preserves cancellation before any network lookup", async () => {
  const reason = new Error("fixture deadline");
  await assert.rejects(readDesktopDebugEndpoint(process.pid, AbortSignal.abort(reason)), (error) => error === reason);
});

test("desktop CDP requires the browser PID to match the process created by the fixture", () => {
  const pid = 1234;
  const observed = {};
  verifyDesktopDebugOwner(pid, pid, observed);
  assert.equal(observed.browser_pid, pid);
  assert.throws(
    () => verifyDesktopDebugOwner(pid, undefined, {}),
    /Invalid desktop fixture PID/,
  );
  assert.throws(
    () => verifyDesktopDebugOwner(pid, pid + 1, {}),
    /not launched by this desktop fixture/,
  );
});

test("desktop CDP identifies both the application and Electron runtime versions", () => {
  assert.deepEqual(
    desktopVersionsFromCdp("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) AgentsBridge·协作便签/2.0.0 Chrome/148.0.0.0 Electron/42.11.18 Safari/537.36"),
    { version: "2.0.0", electron: "42.11.18" },
  );
  assert.throws(
    () => desktopVersionsFromCdp("Mozilla/5.0 Chrome/148.0.0.0 Safari/537.36"),
    /did not identify an Electron app/,
  );
});
