import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import files, { open } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { withClosingWindow } from "../scripts/desktop-qa-close.mjs";
import { readArtifactFile } from "../src/bridge/artifact-files.mjs";
import { serveDesktopProbes } from "../src/bridge/local-pipe.mjs";
import { uiPipeFor } from "../src/bridge/paths.mjs";
import { floaterSize } from "../src/desktop/window.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";

function handle(state) {
  return {
    async evaluate(fn, arg) { return structuredClone(await fn(state, arg)); },
    async evaluateHandle(fn, arg) { return handle(await fn(state, arg)); },
    async dispose() {},
  };
}

for (const fault of ["setup", "resize", "still ready", "ignored abort", "inspect", "none"]) {
  test("close during a real artifact read clears native hooks and pending work on " + fault, { timeout: 6500 }, async t => {
    const home = fixtureDirectory("ab-close-");
    const profile = join(home, "window.json");
    const artifact = { id: "delivery", name: "test.txt", path: join(home, "test.txt") };
    const pipe = uiPipeFor(home);
    writeFileSync(profile, '{"floating":false}');
    writeFileSync(artifact.path, "more than one byte");
    t.after(serveDesktopProbes(pipe, () => fault === "still ready"));
    const originalOpen = open;
    const app = new EventEmitter();
    const lifetime = new AbortController();
    const failure = Error(fault);
    let closes = 0, opening, opens = 0;
    const gates = [];
    const requests = {
      holdRpc() {
        const received = Promise.withResolvers();
        const allowed = Promise.withResolvers();
        const entry = {
          arrived: received.promise, arrive: received.resolve, allowed: allowed.promise,
          release() {
            if (entry.released) return;
            entry.released = true;
            allowed.resolve();
            if (entry === gates[1]) {
              // The acknowledgement can destroy the target immediately.
              restored();
              app.emit("close");
            }
          },
        };
        gates.push(entry);
        return entry;
      },
      allowRpc() {},
    };
    const host = {
      setBounds() { assert.fail("first compact write should close the note"); },
      isDestroyed: () => false,
      isMinimized: () => false,
      webContents: { send() {} },
      close() {
        closes++;
        lifetime.abort();
        gates[1].arrive();
      },
    };
    const { setBounds, webContents: { send } } = host;
    function restored() {
      assert.equal(host.setBounds, setBounds);
      assert.equal(host.webContents.send, send);
      assert.equal(files.open, originalOpen);
      assert.equal(open, originalOpen);
    }
    const bridge = {
      async openArtifact(id, folder) {
        assert.equal(id, artifact.id);
        if (folder) return false;
        if (++opens === 1) {
          opening = readArtifactFile(artifact.path, fault === "ignored abort" ? {} : { signal: lifetime.signal });
          await opening;
          return true;
        }
        gates[0].arrive();
        await gates[0].allowed;
        return !lifetime.signal.aborted;
      },
      window(action) {
        assert.equal(action, "floater");
        if (fault === "resize") throw failure;
        host.setBounds(floaterSize);
      },
      copy: () => !lifetime.signal.aborted,
      request: async () => lifetime.signal.throwIfAborted(),
    };
    const page = {
      async waitForFunction() { return handle(true); },
      async evaluateHandle(fn, arg) {
        if (fault === "setup") throw failure;
        return handle(await page.evaluate(fn, arg));
      },
      async evaluate(fn, arg) { return runInNewContext("(" + fn + ")(arg)", { arg, window: { bridge } }); },
    };
    const result = withClosingWindow({ app, nativeWindow: handle(host), page },
      { requests, profile, pipe, artifact }, async verify => {
        assert.equal(closes, 2);
        assert.equal(opens, 2);
        assert.equal(gates[1].released, undefined);
        if (fault === "inspect") throw failure;
        await verify();
      });
    if (fault === "none") await result;
    else if (fault === "still ready") await assert.rejects(result, /still answered/);
    else if (fault === "ignored abort") await assert.rejects(result, /did not reject/);
    else await assert.rejects(result, error => error === failure);
    assert.equal(app.listenerCount("close"), 0);
    assert.ok(gates.every(item => item.released));
    restored();
    if (opening) await assert.rejects(opening);
  });
}
