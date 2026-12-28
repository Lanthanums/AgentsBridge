import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { callEndpoint } from "../src/bridge/client.mjs";
import { controlDesktopRequests, withCommandReplies, withHeldDesktopClose } from "../scripts/desktop-qa-http.mjs";
import { fixtureDaemon } from "./fixtures/daemon.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";

test("a rejected click or a premature exit cannot leave a pending close receipt", { timeout: 2000 }, async () => {
  const server = createServer();
  const failure = new Error("close click failed");
  const inspect = () => assert.fail("no close was admitted");
  await assert.rejects(withHeldDesktopClose(server, async () => { throw failure; }, inspect),
    (error) => error === failure);
  await assert.rejects(withHeldDesktopClose(server, async () => {}, inspect), /exited before/);
  assert.deepEqual(server.listeners("request"), []);
});

for (const scenario of ["normal", "inspect", "cleanup", "both", "rejected"]) {
  test("desktop handoff holds only an admitted close receipt and releases it after " + scenario,
    { timeout: 10000 }, async (t) => {
      const home = fixtureDirectory("ab-held-close-");
      const daemon = await fixtureDaemon(t, home);
      const { server, engine, journal, descriptor } = daemon;
      const { id } = engine.create({ cwd: home, goal: "Retiring window" });
      const original = server.listeners("request");
      const primary = new Error("successor launched early");
      const secondary = new Error("click cleanup");
      let received = false;
      let inspected = false;
      const close = async () => {
        await callEndpoint(descriptor, "ping");
        if (scenario === "rejected") {
          await callEndpoint({ ...descriptor, token: "invalid" }, "uiClosed", { collab_id: id });
          return;
        }
        const result = await callEndpoint(descriptor, "uiClosed", { collab_id: id });
        assert.deepEqual(result, { ok: true });
        received = true;
        if (scenario === "cleanup" || scenario === "both") throw secondary;
      };
      const running = withHeldDesktopClose(server, close, async (retiringId) => {
        assert.equal(retiringId, id);
        assert.ok(journal.uiClosed(id), "the bridge records the close before its reply is held");
        await callEndpoint(descriptor, "ping");
        assert.equal(received, false);
        inspected = true;
        if (scenario === "inspect" || scenario === "both") throw primary;
        return "successor";
      });
      if (scenario === "rejected") await assert.rejects(running, /403/);
      else if (scenario === "normal") assert.equal(await running, "successor");
      else await assert.rejects(running, (error) => error === (scenario === "cleanup" ? secondary : primary));
      assert.deepEqual(server.listeners("request"), original);
      assert.equal(received, scenario !== "rejected");
      assert.equal(inspected, received);
    });
}

test("paging holds only matching task replies, supports retries and releases pending reads on failure",
  { timeout: 10000 }, async (t) => {
    const home = fixtureDirectory("ab-held-commands-");
    const daemon = await fixtureDaemon(t, home);
    const { server, engine, journal, descriptor } = daemon;
    const collaboration = engine.create({ cwd: home, goal: "Old command page" });
    for (const id of ["one", "two"]) {
      engine.record(engine.get(collaboration.id), "task.queued", { collab_id: collaboration.id, to: "codex", message_type: "request" }, { task_id: id, agent: "codex" });
    }
    const original = server.listeners("request");
    const primary = new Error("failed while reading");
    const read = (task_id, before) => callEndpoint(descriptor, "taskEvents", { task_id, before });
    const requests = [];
    await assert.rejects(withCommandReplies(server, "one", "older", async ({ next, cursors }) => {
      assert.deepEqual((await read("two", 4)).events, []);
      assert.deepEqual((await read("one")).events, []);
      await assert.rejects(read("missing", 4));
      assert.deepEqual(cursors, []);
      for (let index = 0; index < 2; index++) {
        let arrived = false;
        const pending = read("one", 4).then(page => { arrived = true; return page; });
        requests.push(pending);
        const held = await next("command response missing");
        assert.deepEqual(held.page, JSON.parse(JSON.stringify(journal.commandHistory({ task_id: "one", before: 4 }))));
        assert.equal(arrived, false);
        if (index === 0) {
          held.release();
          held.release();
          assert.deepEqual(await pending, held.page);
        }
      }
      assert.deepEqual(cursors, [4, 4]);
      throw primary;
    }), error => error === primary);
    await Promise.all(requests);
    assert.deepEqual(server.listeners("request"), original);
    assert.deepEqual((await read("one", 4)).events, []);
  });

test("reply observation restores pending and malformed responses without taking ownership of handlers", async () => {
  const server = createServer();
  function post(params, inherited) {
    const request = Object.assign(new EventEmitter(), { method: "POST", url: "/rpc" });
    const payloads = [];
    const end = (body) => payloads.push(body);
    const response = Object.assign(new EventEmitter(), { statusCode: 200 });
    if (inherited) Object.setPrototypeOf(response, Object.assign(Object.create(EventEmitter.prototype), { end }));
    else response.end = end;
    server.emit("request", request, response);
    request.emit("data", Buffer.from(JSON.stringify({ method: "taskEvents", params })));
    return { request, response, end, payloads };
  }
  let pending;
  await assert.rejects(withCommandReplies(server, "one", "latest", async ({ next }) => {
    pending = post({ task_id: "one" }, true);
    const malformed = post({ task_id: "one" }, false);
    const invalid = JSON.stringify({ result: { events: [], before: 6 } });
    malformed.response.end(invalid);
    assert.deepEqual(malformed.payloads, [invalid]);
    assert.equal(malformed.response.end, malformed.end);
    await next("missing reply");
  }), /Invalid fixture command page/);
  assert.equal(pending.request.listenerCount("data"), 0);
  assert.equal(pending.response.listenerCount("close"), 0);
  assert.equal(pending.response.end, pending.end);
  assert.equal(Object.hasOwn(pending.response, "end"), false);
  pending.response.end("late");
  assert.deepEqual(pending.payloads, ["late"]);
  assert.deepEqual(server.listeners("request"), []);
});

test("paging requires an unambiguous fixture listener before taking ownership", () => {
  const server = createServer();
  assert.throws(() => controlDesktopRequests(server), /one desktop/);
  server.on("request", () => {});
  server.on("request", () => {});
  const original = server.listeners("request");
  assert.throws(() => controlDesktopRequests(server), /one desktop/);
  assert.deepEqual(server.listeners("request"), original);
});

test("paging keeps overlapping requests separate and returns outstanding work to the original handler", async () => {
  const trace = [];
  const server = createServer(function (request, response) {
    assert.equal(this, server);
    trace.push(request.name);
    response.flushHeaders();
  });
  const original = server.listeners("request");
  const fixture = controlDesktopRequests(server);
  const request = (name, method = "POST", url = "/rpc", statusCode = 200) => {
    const response = Object.assign(new EventEmitter(), {
      statusCode,
      flushHeaders() {},
      end() { this.emit("finish"); this.emit("close"); },
    });
    server.emit("request", { name, method, url }, response);
    return response;
  };
  assert.throws(() => fixture.disconnect(), /No active/);
  request("first", "GET", "/events?after=1");
  await fixture.firstStream.arrived;
  const artifact = fixture.holdRpc();
  request("artifact");
  await artifact.arrived;
  request("cancelled").destroyed = true;
  const close = fixture.holdRpc();
  request("close");
  await close.arrived;
  artifact.release();
  request("still held");
  fixture.allowRpc();
  request("later");
  await Promise.resolve();
  assert.deepEqual(trace, ["later", "artifact"]);
  fixture.firstStream.release();
  await Promise.resolve();
  const reconnect = fixture.disconnect();
  assert.throws(() => fixture.disconnect(), /No active/);
  request("reconnect", "GET", "/events?after=2");
  await reconnect.arrived;
  assert.equal(reconnect.reconnected(), false);
  assert.throws(() => fixture.disconnect(), /No active/);
  assert.deepEqual(trace, ["later", "artifact", "first"]);
  reconnect.release();
  await Promise.resolve();
  assert.equal(reconnect.reconnected(), true);
  const disconnected = fixture.disconnect();
  assert.equal(reconnect.reconnected(), false);
  disconnected.release();
  assert.deepEqual(trace, ["later", "artifact", "first", "reconnect"]);
  assert.equal(fixture.streams.length, 2);
  for (const stream of fixture.streams) {
    assert.equal(stream.status, 200);
    assert.ok(stream.requested_at && stream.headers_at && stream.fixture_close_requested_at);
    assert.ok(stream.finished_at && stream.closed_at);
  }
  const failed = request("failed", "GET", "/events?after=3", 503);
  assert.equal(disconnected.reconnected(), false);
  assert.throws(() => fixture.disconnect(), /No active/);
  failed.end();
  fixture.restore();
  fixture.restore();
  await Promise.resolve();
  assert.deepEqual(trace.slice(4), ["failed", "close", "still held"]);
  close.release();
  await Promise.resolve();
  request("original");
  assert.deepEqual(trace.slice(4), ["failed", "close", "still held", "original"]);
  assert.deepEqual(server.listeners("request"), original);
  assert.throws(() => fixture.holdRpc(), /restored/);
  assert.throws(() => fixture.disconnect(), /No active/);
});
