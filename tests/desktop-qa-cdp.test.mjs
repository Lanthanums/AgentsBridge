import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { replaceBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { desktopRendererLog } from "../scripts/desktop-qa-report.mjs";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import {
  desktopDebugEndpoint,
  desktopVersionsFromCdp,
  readDesktopDebugEndpoint,
  waitForDesktopCollaboration,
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

for (const [kind, ports] of [
  ["an assigned port", [0]],
  ["a Fetch-restricted port", [10080, 6669, 6000]],
]) {
  test(`desktop CDP discovery reads the browser URL on ${kind}`, {
    skip: process.platform !== "win32",
  }, async (t) => {
    const unavailable = [];
    for (const port of ports) {
      let endpoint;
      let assigned;
      try {
        assigned = await listen(t, (request, response) => {
          assert.equal(request.url, "/json/version");
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify({ webSocketDebuggerUrl: endpoint }));
        }, port);
      } catch (error) {
        if (!port || !["EADDRINUSE", "EACCES"].includes(error.code)) throw error;
        unavailable.push(`${port} (${error.code})`);
        continue;
      }
      endpoint = `ws://127.0.0.1:${assigned}/devtools/browser/ab`;
      if (port) {
        // Verify the fixture exercises the behavior that rules out Fetch for CDP.
        await assert.rejects(
          fetch(`http://127.0.0.1:${assigned}/json/version`),
          (error) => error.cause?.message === "bad port",
        );
      }
      const observed = {};
      assert.equal(await readDesktopDebugEndpoint(process.pid, { observed }), endpoint);
      assert.equal(observed.browser_pid, process.pid);
      return;
    }
    t.skip(`Fixture ports unavailable: ${unavailable.join(", ")}`);
  });
}

test("desktop CDP discovery rejects HTTP errors, redirects, and protocol switches", {
  skip: process.platform !== "win32",
  timeout: 90000,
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
  await assert.rejects(readDesktopDebugEndpoint(process.pid), /returned HTTP 101/);
  assert.deepEqual(paths, ["/json/version", "/json/version", "/json/version"]);
});

test("desktop CDP discovery aborts after receiving a partial response", {
  skip: process.platform !== "win32",
  timeout: 45000,
}, async (t) => {
  const controller = new AbortController();
  const partial = Promise.withResolvers();
  const closed = Promise.withResolvers();
  await listen(t, (_request, response) => {
    response.once("close", closed.resolve);
    response.write('{"webSocketDebuggerUrl":', partial.resolve);
  });
  const reason = new Error("fixture cancelled during response");
  const signal = AbortSignal.any([controller.signal, t.signal]);
  const reading = readDesktopDebugEndpoint(process.pid, { signal });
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
  await assert.rejects(readDesktopDebugEndpoint(process.pid, { signal: AbortSignal.abort(reason) }), (error) => error === reason);
});

test("desktop CDP refuses a missing or invalid fixture PID before discovery", async () => {
  for (const pid of [undefined, 0, -1, "123", 1.5, Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(readDesktopDebugEndpoint(pid), /Invalid desktop fixture PID/);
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

test("desktop attachment waits for the expected collaboration and serializes snapshot checks", async () => {
  const ids = [undefined, "previous", "active"];
  let pending = false;
  const page = {
    async evaluate() {
      assert.equal(pending, false);
      pending = true;
      await Promise.resolve();
      pending = false;
      return ids.shift();
    },
  };
  await waitForDesktopCollaboration(page, "active");
  assert.deepEqual(ids, []);
});

test("a stalled or disconnected renderer cannot confirm desktop attachment", async () => {
  const control = new AbortController();
  const reason = new Error("fixture deadline");
  const read = Promise.withResolvers();
  const started = Promise.withResolvers();
  let count = 0;
  const page = { evaluate() { count++; started.resolve(); return read.promise; } };
  const pending = waitForDesktopCollaboration(page, "active", control.signal);
  await started.promise;
  control.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  read.resolve("previous");
  await assert.rejects(waitForDesktopCollaboration(page, "active", control.signal), (error) => error === reason);
  assert.equal(count, 1);
  const closed = new Error("renderer closed");
  await assert.rejects(waitForDesktopCollaboration({ evaluate: async () => { throw closed; } }, "active"),
    (error) => error === closed);
});

async function withLookup(t, name, lookup) {
  // Capture a fake PowerShell query only in this fresh module instance.
  try {
    replaceBuiltin(t, childProcess, "execFile", Object.assign(
      () => assert.fail("unexpected direct launch"), { [promisify.custom]: lookup },
    ));
    return await (name === "session"
      ? import("../scripts/desktop-qa-cdp.mjs?session")
      : import("../scripts/desktop-qa-cdp.mjs?discovery"));
  } finally {
    restoreBuiltins(t);
  }
}

test("CDP checks both system lookups, including cancellation and changed ownership", async (t) => {
  let requests = 0;
  let response;
  const port = await listen(t, (_request, reply) => {
    requests++;
    reply.end(JSON.stringify(response));
  });
  const endpoint = `ws://127.0.0.1:${port}/devtools/browser/ab`;
  response = { webSocketDebuggerUrl: endpoint };
  const listener = { LocalPort: port, OwningProcess: process.pid };
  let rows;
  const lookup = async (_program, args, { signal }) => {
    const next = rows.shift();
    assert.ok(next, "Unexpected extra system lookup");
    assert.match(args.at(-1), new RegExp(next.filter));
    return { stdout: next.read ? next.read(signal) : JSON.stringify(next.value) };
  };
  const { readDesktopDebugEndpoint: discover } = await withLookup(t, "discovery", lookup);
  const pid = { filter: "OwningProcess = " + process.pid, value: listener };
  const owner = { filter: "LocalPort = " + port, value: [listener] };
  const observed = {};
  rows = [pid, owner];
  assert.equal(await discover(process.pid, { observed }), endpoint);
  assert.equal(observed.browser_pid, process.pid);
  assert.equal(requests, 1);
  assert.equal(rows.length, 0);

  for (const value of [null, 7, {}, [listener, listener], { ...listener, LocalPort: 65536 },
    { ...listener, OwningProcess: process.pid + 1 }, { ...listener, LocalPort: String(port) }]) {
    rows = [{ ...pid, value }];
    await assert.rejects(discover(process.pid), /listener|port/);
  }
  assert.equal(requests, 1, "inconsistent process rows must fail before HTTP");
  for (const value of [[], {}, [listener, listener], { ...listener, LocalPort: port + 1 }]) {
    rows = [pid, { ...owner, value }];
    await assert.rejects(discover(process.pid), /listener|port/);
  }
  rows = [pid, { ...owner, value: { ...listener, OwningProcess: process.pid + 1 } }];
  await assert.rejects(discover(process.pid, { observed }), /not launched by this desktop fixture/);
  assert.equal(observed.browser_pid, process.pid + 1);

  for (const query of [pid, owner]) {
    const controller = new AbortController();
    const reason = new Error("cancel lookup");
    const read = (signal) => {
      assert.equal(signal, controller.signal);
      controller.abort(reason);
      throw new Error("PowerShell aborted");
    };
    rows = [...(query === owner ? [pid] : []), { ...query, read }];
    await assert.rejects(discover(process.pid, { signal: controller.signal }), (error) => error === reason);
  }
  for (response of [null, [], {}, { webSocketDebuggerUrl: 1 }]) {
    rows = [pid];
    await assert.rejects(discover(process.pid), /Invalid DevTools endpoint/);
  }
});

test("a CDP session binds one verified page and detaches both close waits on every outcome", async (t) => {
  const root = fixtureDirectory("ab-cdp-target-");
  const document = join(root, "dist", "ui", "index.html");
  mkdirSync(join(root, "dist", "ui"), { recursive: true });
  writeFileSync(document, "");
  const target = { appPath: root, appVersion: "4.1.0", expectedElectron: "42.11.18", executablePath: realpathSync(process.execPath) };
  const port = await listen(t, (_request, response) => response.end(JSON.stringify({
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/ab`,
  })));
  const { desktopDebugSession } = await withLookup(t, "session", async () => ({
    stdout: JSON.stringify({ LocalPort: port, OwningProcess: process.pid }),
  }));
  const renderer = desktopRendererLog();
  const session = desktopDebugSession(target, renderer);
  let browser, cancel;
  t.mock.method(chromium, "connectOverCDP", async () => {
    if (cancel) await session.disconnect();
    return browser;
  });
  let previous;
  for (const stage of ["click", "sync", "context", "page", "cancel", "exit first", "disconnect first"]) {
    cancel = stage === "cancel";
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, pid: process.pid, spawnfile: process.execPath });
    const observed = { collaboration_id: "active" };
    let closed = 0, detached = 0;
    const page = Object.assign(new EventEmitter(), {
      setDefaultTimeout() {},
      pageErrors: () => [],
      evaluate: async () => "active",
      url: () => stage === "page" ? "about:wrong" : pathToFileURL(document).href,
      getByLabel() {
        if (stage === "sync") throw new Error("sync");
        return { async click() {
          if (stage === "click") throw new Error("click");
          if (stage === "exit first") child.emit("exit", 0);
          browser.emit("disconnected", browser);
          if (stage === "disconnect first") child.emit("exit", 0);
        } };
      },
    });
    browser = Object.assign(new EventEmitter(), {
      async newBrowserCDPSession() {
        return {
          send: async () => ({ userAgent: "Mozilla AgentsBridge/4.1.0 Chrome/148 Electron/42.11.18" }),
          detach: async () => { detached++; },
        };
      },
      contexts: () => stage === "context" ? [] : [{ pages: () => [page] }],
      close() { closed++; },
    });
    const run = session.attach({ child, observed });
    if (stage === "exit first") await assert.rejects(session.attach({ child, observed }), /already attached/);
    if (cancel) await assert.rejects(run, /attachment cancelled/);
    else if (stage === "context" || stage === "page") {
      await assert.rejects(run, stage === "context" ? /no context/ : /non-file/);
    } else {
      assert.equal(await run, page);
      assert.equal(observed.browser_pid, child.pid);
      await assert.rejects(session.attach({ child, observed }), /already attached/);
      await assert.rejects(session.close(previous ?? {}), /not attached/);
      if (stage === "click" || stage === "sync") await assert.rejects(session.close(page), { message: stage });
      else await session.close(page);
      previous = page;
    }
    assert.equal(detached, Number(!cancel));
    assert.equal(browser.listenerCount("disconnected"), 0);
    assert.equal(browser.listenerCount("error"), 0);
    assert.equal(child.listenerCount("exit"), 0);
    assert.equal(child.listenerCount("error"), 0);
    await session.disconnect();
    await session.disconnect();
    assert.equal(closed, Number(!stage.endsWith("first")));
  }
});
