import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { fixtureDirectory } from "./fixtures/directory.mjs";
import { probeDesktop, serveDesktopProbes } from "../src/bridge/local-pipe.mjs";
import { uiPipeFor } from "../src/bridge/paths.mjs";

async function fixture(t) {
  const path = uiPipeFor(fixtureDirectory("ab-desktop-pipe-"));
  let open = true;
  const stop = serveDesktopProbes(path, () => open);
  t.after(stop);
  await turn();
  async function connect() {
    const socket = net.createConnection(path);
    t.after(() => socket.destroy());
    socket.on("error", () => socket.destroy());
    await once(socket, "connect");
    return socket;
  }
  return { path, stop, connect, retire: () => { open = false; } };
}

test("a closing note stays occupied until it releases the pipe", { timeout: 4000 }, async (t) => {
  const { path, stop, connect, retire } = await fixture(t);
  const probe = () => probeDesktop(path, t.signal);
  assert.equal(await probe(), "ready");
  const peer = await connect();
  const response = once(peer, "data");
  peer.write("ping\n");
  assert.equal((await response)[0].toString(), "ok\n");
  peer.destroy();
  retire();
  assert.equal(await probe(), "occupied");
  stop();
  await turn();
  assert.equal(await probe(), "absent");
});

test("a silent peer expires without interfering with another desktop probe", { timeout: 4000 }, async (t) => {
  const { path, connect } = await fixture(t);
  const idle = await connect();
  const closed = new Promise((resolve) => idle.once("close", resolve));
  assert.equal(await probeDesktop(path, t.signal), "ready");
  await closed;
  assert.equal(idle.destroyed, true);
  assert.equal(await probeDesktop(path, t.signal), "ready");
});

test("shutdown retires all accepted probes immediately even before their first bytes", { timeout: 4000 }, async (t) => {
  const { stop, connect } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const peers = await Promise.all(Array.from({ length: 6 }, () => connect()));
  const closed = peers.map((peer) => new Promise((resolve) => peer.once("close", resolve)));
  await turn();
  stop();
  stop();
  await Promise.all(closed);
  assert.ok(peers.every((peer) => peer.destroyed));
});

test("cancellation before or during connection leaves no late probe write", async (t) => {
  const writes = [], peers = [];
  t.mock.method(net, "createConnection", () => {
    const socket = new net.Socket();
    socket.write = (value) => { writes.push(value); return true; };
    peers.push(socket);
    return socket;
  });
  assert.equal(await probeDesktop("fixture", AbortSignal.abort()), "unknown");
  assert.equal(peers.length, 0);
  const controller = new AbortController();
  const answer = probeDesktop("fixture", controller.signal);
  controller.abort();
  assert.equal(await answer, "unknown");
  assert.equal(peers[0].destroyed, true);
  peers[0].emit("connect");
  assert.deepEqual(writes, []);
});

test("the readiness handler still replies on the first data chunk", { timeout: 4000 }, async (t) => {
  const { connect } = await fixture(t);
  const peer = await connect();
  const response = once(peer, "data");
  peer.write("p");
  assert.equal((await response)[0].toString(), "ok\n");
});
