import test from "node:test";
import assert from "node:assert/strict";
import { createCommandReads, emptyCollaborationView, prepareFeedUpdate } from "../src/ui/collaboration-feed.ts";
import { messageBodyText, messageContentReference } from "../src/ui/content-references.ts";
import { presentationSchedule } from "../src/ui/use-presentation-clock.ts";
import { arrivalCues, collectArrivals } from "../src/ui/arrivals.ts";
import { collectCommands, projectCommandPage } from "../src/ui/command-pages.ts";
import { completionStatus } from "../src/bridge/completion.mjs";
import { compactPresentation } from "../src/ui/compact-presentation.ts";
import { artifactCards, handoffVersions, deliveryPresentation, deliveryStatus, hasDeliveryError } from "../src/ui/delivery-presentation.ts";
import { commandRuntime, commandStatus, runningCommands } from "../src/ui/command-presentation.ts";
import { agentName, journalText, journalTimestamp, messageGraph, messageHistory, messagePageControls, messageRouteLabel, roundActivity, collaborationStatus, collaborationTitle, historyTitle, emptyGraphText } from "../src/ui/presentation.ts";
import { insideMenuTriangle } from "../src/ui/menu-aim.ts";
import { layoutGraph } from "../src/ui/graph-layout.ts";
import { placeMessageChips } from "../src/ui/chip-layout.ts";
import { workerKinds } from "../src/bridge/agents.mjs";
import { avatarAgents, avatarStateFor, avatarStateNames, avatarStyle, longThinkingAt, participantPresentation, projectAvatarEvent } from "../src/ui/avatar-state.ts";
import {
  emptyModel,
  hydrateSnapshot,
  mergeIndex,
  project,
} from "../src/ui/model.ts";
import {
  clampBounds,
  dockBounds,
  dockMetrics,
  shouldDock,
  inDockZone,
  roundedWindowShape,
  dragPlacement,
  dockSize,
} from "../src/desktop/window.mjs";

test("local arrival cues separate avatar duration from message freshness and suppress stopped work", (t) => {
  let now = 400;
  t.mock.method(performance, "now", () => now);
  const received = new Map([["event", 0]]);
  const effect = { key: "event", type: "wake" };
  const agent = { agent: "dsh" };
  const round = { state: "active", avatarFacts: { dsh: { effect } } };
  const { cue, fresh, agentCue } = arrivalCues(received, round, true, 500);
  assert.equal(fresh("missing"), false);
  assert.equal(cue({ key: "missing", type: "done" }), undefined);
  assert.deepEqual(agentCue(agent), { ...effect, age: 400 });
  assert.equal(agentCue({ ...agent, external: true }), undefined);
  const hidden = arrivalCues(received, round, false, 500);
  assert.equal(hidden.fresh("event"), false);
  assert.equal(hidden.agentCue(agent), undefined);
  const stopped = { ...round, state: "stopped" };
  assert.equal(arrivalCues(received, stopped, true, 500).agentCue(agent), undefined);
  stopped.avatarRoundEffect = { key: "event", type: "cancelled" };
  assert.equal(arrivalCues(received, stopped, true, 500).agentCue(agent).type, "cancelled");
  now = 500;
  assert.equal(cue(effect), undefined);
  now = 1599;
  assert.equal(fresh("event"), true);
  now = 1600;
  assert.equal(fresh("event"), false);
});

test("arrival cues age from receipt, independent of calendar and render time", (t) => {
  let elapsed = 0, wall = Date.now();
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(Date, "now", () => wall);
  const events = [
    { id: "start", seq: 1, type: "collaboration.started", collab_id: "c", epoch: 1 },
    { id: "done", seq: 2, type: "collaboration.state", collab_id: "c", data: { state: "done" } },
  ];
  for (const replay of [false, true]) {
    const apply = prepareFeedUpdate({ type: "events", events }, { replay, browsingHistory: false });
    elapsed += 499;
    wall += 3600000;
    const { model } = apply(emptyCollaborationView());
    const round = model.collaborations.c;
    const { cue, fresh } = arrivalCues(model.arrivals, round, true, 500);
    assert.equal(cue(round.avatarRoundEffect)?.age, 499);
    assert.equal(fresh("done"), true);
    elapsed += 1101;
    wall -= 7200000;
    assert.equal(cue(round.avatarRoundEffect), undefined);
    assert.equal(fresh("done"), false);
  }
});

test("arrival clocks track domain cues but ignore retries and transport receipts", () => {
  const types = [
    "collaboration.started", "participant.joined", "task.queued", "task.running", "task.retrying",
    "metric.first_event", "task.completed", "task.failed", "task.cancelled", "message.sent",
    "message.delivered", "artifact.delivered", "handoff.generated", "collaboration.state", "task.archived",
  ];
  const events = types.map((type, index) => ({
    id: type, seq: index + 1, type, collab_id: "c", agent: "kimi", task_id: "t", epoch: 1,
    data: { agent: "kimi", to: "kimi", from: "user", state: "done" },
  }));
  const view = project(emptyModel(), events, 500);
  assert.deepEqual([...view.arrivals.keys()], [
    "task.running", "task.completed", "task.failed", "task.cancelled", "message.sent",
    "artifact.delivered", "handoff.generated", "collaboration.state",
  ]);
  assert.equal(view.messages.length, 1);
  assert.equal(view.collaborations.c.avatarFacts.kimi.effect.type, "delivery");
  assert.equal(view.collaborations.c.avatarRoundEffect.type, "done");
});

test("compact summaries use the loaded round, even for untitled terminal history", () => {
  const present = (collaboration, view) => compactPresentation({
    collaboration, view, meta: {}, fresh: () => false, activity: roundActivity(collaboration, completionStatus({})),
    error: "", messages: [], describeAgent: () => assert.fail("unexpected participant"),
  });
  assert.deepEqual(present(undefined, "floater"), {
    view: "floater", heading: "AgentsBridge · 协作便签", lead: undefined, others: [],
    summary: "等待协作事件", line: "等待协作事件",
  });
  assert.deepEqual(present(undefined, "ball"), {
    view: "ball", label: "AgentsBridge", lead: undefined, active: false,
    summary: "等待协作事件", line: "打开协作便签", dockState: "idle",
    badge: undefined, delivery: undefined,
  });
  for (const state of ["active", "done", "stopped", "awaiting_review", "needs_work", "future"]) {
    for (const title of [undefined, "", "  ", " 真实标题 "]) {
      const round = { id: "旧记录", state, title };
      for (const mode of ["ball", "floater"]) {
        const view = present(round, mode);
        assert.equal(view.summary, collaborationTitle(round));
        assert.equal(view.line, view.summary);
        if (mode === "ball") assert.equal(view.label, collaborationStatus(state).label);
      }
    }
  }
});

test("the floater and dock share the lead and preserve activity, handoff and peer priority", () => {
  const describe = (overrides, actionText = null, error = "", view = "floater") => {
    const collaboration = {
      id: "c", title: "原始标题", state: "active",
      participants: { kimi: { agent: "kimi", state: "thinking" } }, ...overrides,
    };
    return compactPresentation({
      collaboration, activity: roundActivity(collaboration, completionStatus({})), error,
      view, meta: {}, fresh: () => false,
      describeAgent: () => ({ state: "thinking", status: "思考中 · 00:12", actionText }),
      messages: [{ from: "kimi", to: "bridge" }, { from: "dsh", to: "kimi" }, { from: "user", to: "dsh" }],
    });
  };
  const waiting = { participants: { kimi: { agent: "kimi", state: "waiting" } } };
  const delivered = { handoff: { event_id: "h" } };
  assert.equal(describe(delivered, "执行中").summary, "执行中");
  assert.equal(describe(delivered).summary, "思考中 · 00:12");
  assert.equal(describe({ ...delivered, ...waiting }).summary, "本轮交接已生成");
  assert.equal(describe(waiting).summary, "与 DSH 协作");
  assert.equal(describe({ ...delivered, state: "done" }, "过期").summary, "本轮交接已生成");
  assert.equal(describe({ state: "stopped" }, "过期").summary, "原始标题");
  const ball = (round, error = "") => describe(round, null, error, "ball");
  for (const round of [{}, waiting, delivered, { ...delivered, ...waiting }, { state: "stopped" }]) {
    assert.equal(ball(round).summary, describe(round).summary);
    assert.deepEqual(ball(round).lead, describe(round).lead);
  }
  assert.equal(ball({}).dockState, "running");
  assert.equal(ball({ ...waiting, process_error: "blocked" }).dockState, "error");
  const error = "Error invoking remote method 'bridge:request': Error: 写入失败";
  const failure = describe({}, "执行中", error);
  assert.equal(failure.line, "写入失败");
  assert.equal(failure.summary, "执行中");
  assert.equal(ball({}, error).dockState, "error");
  for (const text of ["一般错误", "Error invoking remote method 'x': Error: ", "原因 Error invoking remote method 'x': 无效"])
    assert.equal(describe({}, null, text).line, text);
});

test("the dock shows one fresh delivery and never rechecks an already selected handoff", t => {
  const handoff = { event_id: "handoff" };
  const file = { event_id: "file" };
  const round = { id: "c", state: "done", handoff, artifacts: [file] };
  const arrivals = new Map([["handoff", 0], ["file", 800]]);
  let now = 1599;
  t.mock.method(performance, "now", () => now++);
  const show = (collaboration, visible = true) => compactPresentation({
    view: "ball", meta: {}, collaboration, messages: [], error: "",
    activity: roundActivity(collaboration, completionStatus({})),
    describeAgent: assert.fail, fresh: arrivalCues(arrivals, collaboration, visible, 500).fresh,
  });
  assert.equal(show(round).delivery, "handoff");
  assert.equal(now, 1600);
  assert.equal(show(round).delivery, "file");
  assert.equal(show(round, false).delivery, undefined);
  assert.equal(show({ ...round, artifacts: [file, { event_id: "unseen" }] }).delivery, undefined);
  assert.equal(show({ ...round, handoff: undefined }).delivery, "file");
  now = 2400;
  assert.equal(show(round).delivery, undefined);
});

test("dock drag text and pending badges are independent of floater agents and titles", () => {
  const agents = [{ agent: "kimi", state: "waiting" }, { agent: "dsh", state: "tool" }];
  const described = [];
  const present = (view, meta, pendingCount) => compactPresentation({
    view, meta, collaboration: { id: "c", state: "active" }, messages: [], error: "",
    activity: { leader: agents[1], agents, pendingCount, running: true, terminal: false },
    describeAgent(p) { described.push(p.agent); return { state: p.state, status: "等待" }; },
    fresh: () => false,
  });
  assert.equal(present("ball", {}, 0).badge, undefined);
  assert.deepEqual(present("ball", {}, 9).badge, { count: 9, title: "9 项待处理" });
  assert.deepEqual(present("ball", {}, 10).badge, { count: "9+", title: "10 项待处理" });
  assert.equal(present("ball", { dragging: true }, 0).label, "松手后展开");
  assert.equal(present("ball", { dragging: true, dockHint: true }, 0).label, "松手后吸附");
  assert.ok(described.every(name => name === "dsh"));
  const floater = present("floater", {}, 0);
  assert.equal(floater.heading, "DSH · 进行中");
  assert.deepEqual(floater.others.map(({ agent, title }) => [agent, title]), [["kimi", "Kimi · 等待"]]);
  assert.deepEqual(described.slice(-2), ["dsh", "kimi"]);
});

test("file approval requires an eligible round and the exact displayed delivery", () => {
  const round = { id: "here", state: "active" };
  const file = { event_id: "a", path: "C:\\one.md", sha256: "v1" };
  const context = { collaboration: round, latest: [file], busy: false, replay: false };
  function render(artifact = file, owner = round, options = {}) {
    const [card] = artifactCards({ round: owner, artifacts: [artifact] }, { ...context, ...options });
    assert.equal(card.file, artifact);
    return card;
  }
  assert.equal(render({ ...file }).approveId, file.event_id);
  for (const changed of [{ event_id: "b" }, { path: "C:\\ONE.md" }, { sha256: "v2" }])
    assert.equal(render({ ...file, ...changed }).approveId, undefined);
  for (const options of [
    { busy: true }, { replay: true }, { latest: [] },
    { collaboration: { ...round, state: "done" } }, { collaboration: { ...round, state: "stopped" } },
  ]) assert.equal(render(file, round, options).approveId, undefined);
  const other = { id: "upstream" };
  assert.equal(render(file, other).approveId, undefined);
  for (const approval of [{ artifact_reviews: { a: { artifact_id: "a" } } }, { accepted_artifact_ids: ["a"] }]) {
    const card = render(file, { ...round, ...approval });
    assert.equal(card.accepted, true);
    assert.equal(card.approveId, undefined);
    assert.equal(render(file, { ...other, ...approval }).accepted, true);
    assert.equal(render(file, other, { collaboration: { ...round, ...approval } }).accepted, false);
  }
  for (const invalid of [{ event_id: "" }, { event_id: false }, { path: null }, { path: "\0" }, { sha256: {} }]) {
    const record = { ...file, ...invalid };
    const card = render(record, round, { latest: [record] });
    assert.equal(card.view.openId, undefined);
    assert.equal(card.approveId, undefined);
  }
});

test("a group of file cards scans each version and acceptance list only once", () => {
  const count = 160;
  const files = Array.from({ length: count }, (_, i) => ({ event_id: "file-" + i, path: i + ".md", sha256: "v" }));
  let reads = 0;
  const tracked = array => new Proxy(array, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const ids = files.slice(0, count / 2).map(file => file.event_id);
  const round = { id: "c", accepted_artifact_ids: tracked(ids) };
  const cards = artifactCards({ round, artifacts: files }, {
    collaboration: round, latest: tracked(files), replay: false, busy: false,
  });
  assert.equal(cards.filter(card => card.approveId).length, count / 2);
  assert.equal(cards.filter(card => card.accepted).length, count / 2);
  assert.ok(reads <= files.length + ids.length, "file lists must not be scanned for each card");
});

test("handoff recovery, continuation and the compact error signal use different evidence", () => {
  const handoff = { path: "report.json", event_id: "report" };
  const done = { state: "done", handoff };
  const stopped = { state: "stopped", handoff };
  const closed = { verified: true, failures: [] };
  const blocked = { verified: false, failures: ["left", "busy"] };
  const pending = deliveryStatus(stopped, false);
  assert.equal(pending.recoveryNeeded, true);
  assert.equal(pending.notice, "");
  assert.equal(pending.canContinue, false);
  assert.equal(pending.continueLabel, "等待进程回收确认…");
  assert.equal(hasDeliveryError(stopped), false);
  assert.equal(deliveryStatus(stopped, true).recoveryNeeded, false);
  assert.equal(deliveryStatus({ ...stopped, processes: closed }, false).canContinue, true);
  assert.equal(deliveryStatus({ ...done, cleanup_pending: true }, false).canContinue, false);
  assert.equal(deliveryStatus(done, false).canContinue, true);
  assert.equal(deliveryStatus({ state: "done" }, false).notice, "交接文件尚未生成");
  assert.equal(deliveryStatus({ state: "done" }, true).notice, "");
  const failed = { ...done, processes: blocked };
  assert.equal(hasDeliveryError(failed), false);
  assert.deepEqual(deliveryStatus(failed, true), {
    notice: "进程清理尚未确认：left；busy", recoveryNeeded: true,
    canContinue: false, continueLabel: "发起下一轮合作",
  });
  const stale = { ...done, handoff_error: "cannot write", processes: closed };
  assert.equal(deliveryStatus(stale, false).canContinue, false);
  assert.equal(hasDeliveryError(stale), true);
});

test("the latest notification and ordered diagnostics agree across delivery surfaces", () => {
  const round = {
    state: "done", review_error: "review", process_error: "stop", handoff_error: "disk",
    notification_failures: [{ error: "old" }, { error: "latest" }],
  };
  assert.equal(deliveryStatus(round, false).notice,
    "review 进程清理未能完成：stop 交接文件未能写入：disk 结果已记录，回投未送达（latest）");
  assert.equal(hasDeliveryError({ notification_failures: round.notification_failures }), true);
  assert.equal(hasDeliveryError({ process_error: "stop" }), true);
  assert.equal(hasDeliveryError({ notification_failures: [{ error: "old" }, {}] }), false);
  assert.equal(hasDeliveryError({ review_error: "review" }), false);
  assert.equal(hasDeliveryError(), false);
});

test("delivery display preserves the record and keeps unusable references out of file actions", () => {
  const file = Object.freeze({
    event_id: "done", time: "2026-01-02", path: "C:\\work\\file.JS", sha256: "digest",
    summary: { text: "<b>raw</b>" },
  });
  const expected = {
    name: "file.JS", kind: "code", path: file.path, summary: JSON.stringify(file.summary),
    time: file.time, sha256: file.sha256, openId: file.event_id,
  };
  assert.deepEqual(deliveryPresentation(file), expected);
  for (const path of [undefined, "", null, 0, ["C:\\file.js"], { toString: null }, "bad\0path"]) {
    const view = deliveryPresentation({ ...file, path });
    assert.equal(view.name, "文件路径不可用");
    assert.equal(view.kind, "document");
    assert.equal(view.path, undefined);
    assert.equal(view.summary, expected.summary);
    assert.equal(view.openId, undefined);
  }
  for (const event_id of [undefined, null, false, 7, "", [], {}])
    assert.equal(deliveryPresentation({ ...file, event_id }).openId, undefined);
  for (const sha256 of [0, {}, ["v"]])
    assert.deepEqual(deliveryPresentation({ ...file, sha256 }), { ...expected, sha256: undefined, openId: undefined });
  for (const sha256 of [null, undefined])
    assert.equal(deliveryPresentation({ ...file, sha256 }).openId, file.event_id);
  for (const [name, kind] of [["pic.Svg", "media"], ["1.xlsx", "table"], ["a.7z", "archive"], ["readme", "document"]]) {
    const view = deliveryPresentation({ ...file, path: "/dir/" + name, time: {}, summary: ["old", " text"] });
    assert.equal(view.name, name);
    assert.equal(view.kind, kind);
    assert.equal(view.summary, "old text");
    assert.equal(view.time, undefined);
  }
});

test("tool display keeps provider data intact when replay or sparse command rows contain structured fields", () => {
  const command = { exe: "echo", args: ["<b>测试</b>"], toString: null };
  const observation = {
    type: "command.started", seq: 3, id: "start", task_id: "task", collab_id: "c", agent: "dsh",
    data: { id: "tool", command },
  };
  const summary = { output: [0, false, null] };
  const complete = { ...observation, type: "command.completed", seq: 5, id: "end", data: { id: "tool", summary } };
  const live = project(emptyModel(), [
    { type: "collaboration.started", seq: 1, id: "round", collab_id: "c", data: {} },
    { type: "participant.joined", seq: 2, id: "join", collab_id: "c", data: { agent: "dsh" } },
    observation,
    { ...observation, type: "agent.state", seq: 4, id: "action", data: { state: "tool", action: command } },
    complete,
  ], 0);
  assert.equal(live.collaborations.c.participants.dsh.action, command);
  const cold = projectCommandPage([complete], {
    started_seq_by_event: { end: 3 },
    inherited_fields_by_event: { end: { command: { seq: 3, value: command } } },
  });
  for (const table of [live.commands, cold]) {
    const [row] = Object.values(table);
    assert.equal(row.command, command);
    assert.equal(row.summary, summary);
    assert.equal(journalText(row.command), JSON.stringify(command));
    assert.equal(journalText(row.summary), JSON.stringify(summary));
  }
});

test("tool display preserves literal text, numbers, absent values and historical arrays of text", () => {
  for (const [value, text] of [
    [" echo  你好\n\t", " echo  你好\n\t"], [0, "0"], [null, ""], [undefined, ""], [true, ""], [false, ""],
    [["echo ", ["hi", false, 0], null], "echo hi0"], [["arg ", { a: 1 }], 'arg {"a":1}'],
  ]) assert.equal(journalText(value), text);
  assert.equal(journalText(["echo", "hello", false, null], "label"), "echo,hello,false,");
  assert.equal(journalText({ toString: "raw" }, "label"), '{"toString":"raw"}');
});

test("nested journal fragments keep label boundaries without using the call stack", () => {
  const shared = ["A", [null, false, 4], [], "B"];
  let nested = shared;
  for (let depth = 0; depth < 12000; depth++) nested = [nested];
  const fragments = [[], shared, nested, , ["tail"]];
  assert.equal(journalText(fragments), "A4BA4Btail");
  assert.equal(journalText(fragments, "label"), ",A,,false,4,,B,A,,false,4,,B,,tail");
});

test("one unprintable journal object cannot hide the neighboring text", () => {
  const invalid = {};
  invalid.self = invalid;
  const cycle = [];
  cycle.push(cycle);
  for (const value of [invalid, cycle])
    assert.equal(journalText(["first", value, "last"]), "first[内容无法显示]last");
  const json = '{"x":'.repeat(12000) + '"leaf"' + '}'.repeat(12000);
  const text = journalText(JSON.parse(json));
  assert.ok(text === json || text === "[内容无法显示]");
});

test("further observations cannot mutate a published command or receipt snapshot", () => {
  const commands = collectCommands({});
  const arrivals = collectArrivals(new Map(), 10);
  const record = (seq) => {
    commands.record({ id: "e" + seq, seq, collab_id: "c", task_id: "t", type: "command.updated", data: { id: "tool" } });
    arrivals.record({ id: "m" + seq, type: "message.sent" }, true);
  };
  record(1);
  const oldCommands = commands.snapshot();
  const oldArrivals = arrivals.snapshot();
  record(2);
  assert.deepEqual([Object.values(oldCommands)[0].seq, oldArrivals.size], [1, 1]);
  assert.deepEqual([Object.values(commands.snapshot())[0].seq, arrivals.snapshot().size], [2, 2]);
});

test("refreshing a local arrival keeps the original position in the receipt window", () => {
  const full = new Map(Array.from({ length: 64 }, (_, i) => [String(i), 1]));
  const arrivals = collectArrivals(full, 2);
  arrivals.record({ id: "0", type: "message.sent" }, true);
  const refreshed = arrivals.snapshot();
  assert.equal(refreshed.size, 64);
  assert.equal(refreshed.get("0"), 2);
  arrivals.record({ id: "64", type: "message.sent" }, true);
  const next = arrivals.snapshot();
  assert.equal(next.has("0"), false);
  assert.equal(next.get("1"), 1);
  assert.equal(next.get("64"), 2);
  assert.equal(full.get("0"), 1);
});

test("arrival clocks are copied only for fresh visible cues with a receipt time", () => {
  const event = (seq, type, data = {}) => ({ id: "e" + seq, seq, type, collab_id: "c", data });
  const initial = emptyModel();
  const started = project(initial, [event(1, "collaboration.started")], 0);
  assert.equal(started.arrivals, initial.arrivals);
  const received = project(started, [event(2, "message.sent"), event(3, "message.sent")], 0);
  assert.deepEqual([...received.arrivals], [["e2", 0], ["e3", 0]]);
  assert.equal(initial.arrivals.size, 0);
  const ignored = project(received, [
    event(3, "message.sent"), event(4, "message.sent", { internal: true }), event(5, "message.delivered"),
  ], 10);
  assert.equal(ignored.arrivals, received.arrivals);
  const replay = project(ignored, [event(6, "message.sent")]);
  assert.equal(replay.arrivals, received.arrivals);
  const next = project(replay, [event(7, "message.sent")], 20);
  assert.deepEqual([...next.arrivals], [["e2", 0], ["e3", 0], ["e7", 20]]);
  assert.equal(received.arrivals.has("e7"), false);
});

test("structured message bodies stay readable but their display text is never proof of an original", () => {
  const start = { id: "start", seq: 1, type: "collaboration.started", collab_id: "c", data: {} };
  const before = project(emptyModel(), [start]);
  for (const [body, expected] of [
    [{ raw: "hello" }, '{"raw":"hello"}'],
    [["part", [" ", { text: "你好" }]], 'part {"text":"你好"}'],
    [42, "42"],
    [true, ""],
  ]) {
    const path = { path: "real", bytes: Buffer.byteLength(expected) };
    for (const full_ref of [undefined, path]) {
      const data = { body, full_ref, from: ["dsh"], to: "kimi", type: {} };
      const original = structuredClone(data);
      const event = { id: "late", seq: 2, type: "message.sent", collab_id: "c", data };
      const replay = project(emptyModel(), [start, event]);
      const live = project(before, [event], 1);
      const history = hydrateSnapshot({
        collaboration: before.collaborations.c, cursor: 2, history: { events: [event] },
      });
      assert.deepEqual(replay.messages, history.messages);
      assert.deepEqual(live.messages, history.messages);
      const [message] = history.messages;
      assert.equal(message.body, expected);
      assert.equal(message.from, undefined);
      assert.equal(message.to, "kimi");
      assert.equal(message.type, undefined);
      assert.equal(messageRouteLabel(message), "未知参与者 → Kimi");
      const ref = messageContentReference(message);
      assert.equal(ref, full_ref ?? null);
      assert.equal(messageBodyText(message, ref, undefined).copyText, undefined);
      if (ref) assert.equal(messageBodyText(message, ref, { status: "ready", text: "source" }).copyText, "source");
      assert.deepEqual(data, original);
    }
  }
});

test("message ownership and arrival timing follow the envelope and the visible projection", () => {
  const start = { id: "start", seq: 1, type: "collaboration.started", collab_id: "c", data: {} };
  const original = project(emptyModel(), [start]);
  const message = {
    id: "message-envelope", seq: 2, collab_id: "c", task_id: "task-envelope",
    time: "2026-12-04T10:00:00.000Z", type: "message.sent",
    data: {
      id: "payload-id", collab_id: "payload-collaboration", task_id: "payload-task",
      seq: 99, time: "1999-01-01T00:00:00.000Z",
      type: "request", from: "codex", to: "kimi", body: "visible",
    },
  };
  const duplicateId = { ...message, id: "another-envelope", seq: 3 };
  const hidden = Array.from({ length: 70 }, (_, i) => ({
    ...message, id: `hidden-${i}`, seq: i + 4, data: { internal: true, body: "hidden" },
  }));
  const completed = {
    id: "task-completed", seq: 74, collab_id: "c",
    task_id: "task-envelope", type: "task.completed", data: {},
  };
  const projected = project(original, [message, duplicateId, ...hidden, completed], 800);
  assert.deepEqual(projected.messages.map(({ id }) => id), [message.id, duplicateId.id]);
  const [first] = projected.messages;
  for (const field of ["id", "collab_id", "task_id", "seq", "time"])
    assert.equal(first[field], message[field]);
  assert.deepEqual(projected.arrivals, new Map([[message.id, 800], [duplicateId.id, 800], [completed.id, 800]]));
  assert.equal(original.arrivals.size, 0);
  assert.equal(projected.cursor, completed.seq);
  const history = hydrateSnapshot({
    cursor: projected.cursor,
    collaboration: projected.collaborations.c,
    history: { events: [message, duplicateId, ...hidden] },
  });
  assert.deepEqual(history.messages, projected.messages);
  assert.equal(history.arrivals.size, 0);
});

test("budget and independent notification warnings survive replay and clear only the recovered notification", () => {
  const events = [
    ["collaboration.started", { goal: "retain work" }],
    ["result.notification_failed", { reply_to: "one", error: "quota" }],
    ["result.notification_failed", { reply_to: "two", error: "network" }],
    ["budget.exhausted", { reason: "usage_budget" }],
    ["result.notification_delivered", { reply_to: "two" }],
    ["budget.updated", { budget: { max_tokens: 500000 }, exhausted: null }],
  ].map(([type, data], index) => ({
    type,
    data,
    seq: index + 1,
    id: String(index),
    collab_id: "c",
    epoch: 1,
  }));
  const partial = project(emptyModel(), events.slice(0, 4));
  const result = project(partial, events.slice(4));
  assert.deepEqual(result, project(emptyModel(), events));
  assert.equal(partial.collaborations.c.notification_failures.at(-1).error, "network");
  assert.equal(partial.collaborations.c.budget_exhausted.reason, "usage_budget");
  assert.equal(result.collaborations.c.notification_failures.at(-1).error, "quota");
  assert.equal(Object.hasOwn(result.collaborations.c, "budget_exhausted"), false);
  assert.equal(result.collaborations.c.budget.max_tokens, 500000);
  assert.equal(result.collaborations.c.epoch, 1);
  assert.equal(result.collaborations.c.state, "active");
});

test("avatar cues use first-event boundaries and leave task and collaboration semantics in the model", () => {
  const run = projectAvatarEvent(undefined, {
    type: "task.running",
    id: "wake",
    task_id: "new",
  });
  const participant = { agent: "kimi", state: "working" };
  const collaboration = { state: "active", avatarFacts: { kimi: run } };
  assert.equal(
    avatarStateFor(participant, collaboration, null, 0, 60),
    "quiet",
  );
  assert.equal(
    projectAvatarEvent(run, { type: "metric.first_event", task_id: "old" }),
    run,
  );
  collaboration.avatarFacts.kimi = projectAvatarEvent(run, {
    type: "metric.first_event",
    task_id: "new",
  });
  assert.equal(
    avatarStateFor(participant, collaboration, null, 0, 60),
    "working",
  );
  assert.equal(
    avatarStateFor(
      { ...participant, state: "tool" },
      collaboration,
      null,
      0,
      60,
    ),
    "tool",
  );
  const cancelled = projectAvatarEvent(run, {
    type: "task.cancelled",
    task_id: "new",
    id: "cancel",
  });
  assert.deepEqual(cancelled.effect, { key: "cancel", type: "cancelled" });
  assert.equal(cancelled.awaitingFirst, false);
});

test("avatars distinguish long thinking, inferred stall and the designated review gate", () => {
  const participant = { agent: "dsh", state: "thinking" };
  const collaboration = { state: "active" };
  assert.equal(
    avatarStateFor(participant, collaboration, null, 59, 60),
    "thinking",
  );
  assert.equal(
    avatarStateFor(participant, collaboration, null, 60, 60),
    "long",
  );
  assert.equal(
    avatarStateFor(
      { ...participant, state: "suspected_stall" },
      collaboration,
      null,
      60,
      60,
    ),
    "stall",
  );
  assert.equal(
    avatarStateFor(
      participant,
      { state: "awaiting_review", reviewer: "user" },
      null,
      0,
      60,
    ),
    "confirm",
  );
  assert.equal(
    avatarStateFor(
      participant,
      { state: "awaiting_review", reviewer: "kimi" },
      null,
      0,
      60,
    ),
    "waiting",
  );
  assert.equal(
    avatarStateFor(
      participant,
      { state: "awaiting_review", reviewer: "dsh" },
      null,
      0,
      60,
    ),
    "thinking",
  );
  assert.equal(
    avatarStateFor(participant, { state: "stopped" }, null, 0, 60),
    "stopped",
  );
});

test("submenu aim follows the near edge on either side and excludes paths moving away", () => {
  const origin = { x: 200, y: 120 };
  for (const direction of [-1, 1]) {
    const edge = origin.x + direction * 80;
    const rect = { left: edge - (direction < 0 ? 120 : 0), top: 40, bottom: 160 };
    rect.right = rect.left + 120;
    const inside = (dx, y) =>
      insideMenuTriangle(origin, { x: origin.x + direction * dx, y }, rect);
    assert.ok(inside(40, 80));
    assert.ok(inside(40, 140));
    assert.ok(inside(80, 40));
    assert.ok(inside(80, 160));
    assert.equal(inside(40, 79), false);
    assert.equal(inside(40, 141), false);
    assert.equal(inside(-4, 120), false);
    assert.equal(inside(84, 120), false);
  }
});

function nodeCenters(count, stage) {
  const participants = Object.fromEntries(Array.from({ length: count }, (_, i) => {
    const agent = "worker" + i;
    return [agent, { agent, state: "waiting" }];
  }));
  return layoutGraph(messageGraph(participants, []), stage).nodes.map((node) => node.center);
}

test("compact bubbles stay clear of agent labels and nearby bubbles in a narrow six-node canvas", () => {
  const stage = { width: 380, height: 282 };
  const centers = nodeCenters(6, stage);
  const edges = [
    [0, 3],
    [3, 0],
    [1, 4],
    [4, 1],
    [2, 5],
    [5, 2],
  ].map(([from, to]) => ({
    labelX: centers[from].x + (from < to ? -17 : 17),
    labelY: (centers[from].y + centers[to].y) / 2,
  }));
  const chips = placeMessageChips(edges, centers, stage);
  assert.equal(chips.length, edges.length);
  for (const [i, chip] of chips.entries()) {
    assert.ok(chip.x >= 16 && chip.x <= stage.width - 16);
    assert.ok(chip.y >= 16 && chip.y <= stage.height - 16);
    for (const center of centers) {
      assert.ok(
        Math.abs(chip.x - center.x) >= 82 ||
          chip.y + 16 <= center.y + 28 ||
          chip.y - 16 >= center.y + 80,
      );
    }
    for (const other of chips.slice(0, i)) {
      assert.ok(
        Math.abs(chip.x - other.x) >= 32 || Math.abs(chip.y - other.y) >= 32,
      );
    }
  }
});
test("incremental replay has the same projection as the full log and reconnect deduplicates sequence", () => {
  const records = [
    {
      seq: 1,
      id: "1",
      type: "collaboration.started",
      collab_id: "c",
      epoch: 1,
      data: { title: "test" },
    },
    {
      seq: 2,
      id: "2",
      type: "participant.joined",
      collab_id: "c",
      data: { agent: "kimi" },
    },
    {
      seq: 3,
      id: "3",
      type: "agent.state",
      collab_id: "c",
      agent: "kimi",
      data: { state: "thinking", silent_since: "2026-11-04T00:00:00Z" },
    },
  ];
  const split = project(
    project(emptyModel(), records.slice(0, 2)),
    records.slice(1),
  );
  assert.deepEqual(split, project(emptyModel(), records));
  assert.equal(
    participantPresentation(
      split.collaborations.c.participants.kimi, split.collaborations.c,
      null, Date.parse("2026-11-04T00:00:26Z"), 60,
    ).status,
    "思考中 · 00:26",
  );
});
test("a directory row can label an upstream round but never supply a detail or task contents", () => {
  const directory = { items: [
    { id: "old", title: "Legacy", upstream: { collab_id: "first" }, tasks: { task: {} }, artifacts: ["raw"] },
    { id: "first" },
    { id: "current", title: "Listing" },
  ] };
  const detail = { id: "current", upstream: { collab_id: "old" }, title: "Loaded" };
  const snapshot = { collaborations: directory, collaboration: detail };
  const original = structuredClone(snapshot);
  const model = hydrateSnapshot(snapshot);
  const loaded = model.collaborations.current;
  assert.deepEqual(loaded.tasks, {});
  assert.deepEqual(loaded.participants, {});
  assert.deepEqual(loaded.artifacts, []);
  assert.equal(loaded.title, "Loaded");
  const timeline = messageHistory([]).timeline(loaded, model.collaborations);
  assert.deepEqual(timeline.map(({ round }) => round.id), ["current", "old", "first"]);
  assert.equal(timeline[1].round.title, "Legacy");
  for (const id of ["old", "first"]) {
    const entry = model.collaborations[id];
    for (const field of ["tasks", "artifacts", "participants", "usage", "handoff", "artifact_reviews"])
      assert.equal(Object.hasOwn(entry, field), false, id + " directory row manufactured " + field);
    assert.deepEqual(mergeIndex(model, { items: [] }, id).order, []);
  }
  const moved = mergeIndex(model, { items: [{ id: "other" }] }, loaded.id);
  assert.equal(moved.collaborations.current, loaded);
  assert.deepEqual(moved.order, ["other", "current"]);
  const after = project(model, [
    { seq: 1, type: "collaboration.stopped", collab_id: "old", epoch: 2 },
    { seq: 2, type: "task.queued", collab_id: "old", task_id: "task", data: {} },
    { seq: 3, type: "message.sent", collab_id: "old", task_id: "task", data: { body: "late" } },
    { seq: 4, type: "command.started", collab_id: "old", task_id: "task", data: { command: "late" } },
  ]);
  assert.equal(after.collaborations.old.state, "stopped");
  assert.equal(Object.hasOwn(after.collaborations.old, "tasks"), false);
  assert.deepEqual(after.messages, []);
  assert.deepEqual(after.commands, {});
  assert.deepEqual(snapshot, original);
});

test("a late selection can survive a directory update only when its detail was loaded", () => {
  const page = { replay: false, browsingHistory: false };
  const index = { items: [{ id: "listed", title: "Still waiting" }] };
  const update = prepareFeedUpdate({ type: "history-index", index, index_offset: 0 }, page);
  const view = update(emptyCollaborationView());
  const pending = update({ ...view, selected: "listed" });
  assert.equal(pending.selected, null);
  assert.equal(pending.model.collaborations.listed.title, "Still waiting");
  const model = hydrateSnapshot({ collaboration: { id: "listed", title: "Confirmed" } });
  const committed = update({ ...pending, model, selected: "listed" });
  assert.equal(committed.selected, "listed");
  assert.equal(committed.model.collaborations.listed, model.collaborations.listed);
});

test("history identifiers and cues survive paging and incremental projection as own keys", () => {
  const ids = ["__proto__", "constructor", "toString"];
  const starts = ids.map((collab_id, i) => ({
    id: "start-" + i, seq: i + 1, type: "collaboration.started", collab_id, epoch: 1,
    data: { title: "round-" + i },
  }));
  const live = project(emptyModel(), starts);
  const index = { items: ids.map((id) => ({ id, state: "active", epoch: 1 })) };
  const history = hydrateSnapshot({ collaborations: index });
  const selected = mergeIndex(live, { items: [] }, ids[0]);
  assert.equal(selected.collaborations[ids[0]], live.collaborations[ids[0]]);
  assert.deepEqual(selected.order, [ids[0]]);
  for (const model of [live, history, mergeIndex(live, index, ids[1])]) {
    assert.deepEqual(Object.keys(model.collaborations).sort(), [...ids].sort());
    const next = project(model, ids.map((collab_id, i) => ({
      id: "cue-" + i, seq: i + 4, type: "task.running", agent: collab_id, collab_id, task_id: "task",
    })), 30);
    for (const [i, id] of ids.entries()) {
      assert.equal(model.collaborations[id].avatarFacts, undefined);
      const projected = next.collaborations[id];
      assert.equal(projected.id, id);
      assert.equal(projected.avatarFacts[id].effect.key, "cue-" + i);
      assert.equal(next.arrivals.get("cue-" + i), 30);
    }
  }
});

test("unloaded keys and unscoped events cannot select or update a different collaboration", () => {
  const empty = emptyModel();
  for (const id of ["__proto__", "constructor", "toString"]) {
    assert.equal(empty.collaborations[id], undefined);
    assert.deepEqual(mergeIndex(empty, { items: [] }, id).order, []);
  }
  for (const collab_id of [undefined, null]) {
    const key = String(collab_id);
    const active = project(empty, [{ seq: 1, id: "start", type: "collaboration.started", collab_id: key }]);
    const next = project(active, [{ seq: 2, id: "unscoped", type: "collaboration.stopped", collab_id }]);
    assert.equal(next.cursor, 2);
    assert.equal(next.collaborations[key], active.collaborations[key]);
    assert.deepEqual(mergeIndex(next, { items: [] }, collab_id).order, []);
  }
});

test("collaboration labels preserve recorded titles and keep unknown states out of view styles", () => {
  const id = "history-id";
  for (const title of [undefined, null, "", "   "])
    assert.equal(collaborationTitle({ id, title }), id);
  assert.equal(collaborationTitle({ id, title: "  exact title  " }), "  exact title  ");
  for (const state of [undefined, null, "", "running", "active awaiting_review", ["active"], { toString: null }])
    assert.deepEqual(collaborationStatus(state), { key: "unknown", label: "状态未知" });
  for (const [key, label] of Object.entries({
    active: "进行中", awaiting_review: "待验收", stopped: "已停止", done: "已完成", needs_work: "需改进",
  })) assert.deepEqual(collaborationStatus(key), { key, label });
});

test("empty graphs, participants and active history agree on the round outcome", () => {
  for (const [state, label] of [["stopped", "本轮已停止"], ["done", "本轮已完成"]]) {
    const round = { state, tasks: {} };
    const participant = participantPresentation({ agent: "dsh", state: "working" }, round, null, 0, 60);
    assert.equal(participant.status, label);
    assert.equal(emptyGraphText(round), participant.status);
    assert.equal(emptyGraphText({ state, tasks: { task: {} } }), label);
  }
  assert.equal(emptyGraphText({ state: "active", tasks: {} }), "等待派发第一条任务");
  assert.equal(emptyGraphText({ state: "active", tasks: { task: {} } }), "暂无参与者");
  for (const state of ["awaiting_review", "needs_work", "future", undefined])
    assert.equal(emptyGraphText({ state, tasks: {} }), "暂无参与者");
});

test("historical names cannot stand in for inherited labels, avatar effects or completion counts", () => {
  for (const id of ["constructor", "toString", "__proto__"]) {
    const task = { id: "work", to: id, state: "completed" };
    const { agents } = completionStatus({ work: task });
    assert.equal(Object.hasOwn(agents, id), true);
    assert.deepEqual(agents[id], { pending: 0, failed: 0 });
    assert.equal(completionStatus({}).agents[id], undefined);
    assert.equal(agentName(id), id);
    assert.deepEqual(collaborationStatus(id), { key: "unknown", label: "状态未知" });
    const previous = { awaitingFirst: true };
    assert.equal(projectAvatarEvent(previous, { type: id, id }), previous);
    assert.equal(participantPresentation({ agent: id, state: id }, undefined, null, 0, 60).status, "等待");
  }
});

test("missing message endpoints have a label but never supply a graph identity", () => {
  const messages = [
    { id: "old", to: "dsh" },
    { id: "unknown", from: "legacy", to: null },
  ];
  const participants = { dsh: { agent: "dsh" }, undefined: { agent: "undefined" } };
  assert.equal(messageGraph(participants, messages).routes.length, 0);
  assert.equal(messageRouteLabel(messages[0]), "未知参与者 → DSH");
  assert.equal(messageRouteLabel(messages[1]), "legacy → 未知参与者");
  assert.equal(agentName("gemini"), "Gemini CLI");
  assert.equal(agentName("user"), "用户");
});

test("the note and graph agree on present members, including historical empty slots", () => {
  const participants = {
    dsh: null, legacy: { agent: "legacy", state: "left" },
    codex: { agent: "codex", state: "thinking" }, kimi: { agent: "kimi", state: "tool" },
  };
  const completion = completionStatus({ failed: { to: "dsh", state: "failed", id: "failed", message_type: "request" } });
  const active = roundActivity({ participants, state: "active" }, completion);
  assert.deepEqual(active.agents, [participants.codex, participants.kimi]);
  // A reserved empty slot cannot be reintroduced as an external sender.
  const graph = messageGraph(participants, [{ from: "dsh", to: "codex" }]);
  assert.deepEqual(graph.nodes, active.agents);
  assert.deepEqual(graph.routes, []);
  const { dsh, ...withoutSlot } = participants;
  assert.equal(dsh, null);
  assert.equal(messageGraph(withoutSlot, [{ from: "dsh", to: "codex" }]).hasRoute("dsh", "codex"), true);
  assert.equal(active.leader, participants.kimi);
  assert.equal(active.pendingCount, 1);
  assert.equal(active.taskAlert, true);
  assert.equal(active.running, true);
  const stopped = roundActivity({ participants, state: "stopped" }, completion);
  assert.equal(stopped.leader, participants.codex);
  assert.equal(stopped.working, false);
  assert.equal(stopped.pendingCount, 0);
  assert.equal(stopped.taskAlert, false);
  assert.equal(stopped.running, false);
});

test("history shares a single grouping with the graph and stops at missing or repeated rounds", () => {
  const current = { id: "new", upstream: { collab_id: "__proto__" } };
  const earlier = { id: "__proto__", upstream: { collab_id: "empty" } };
  const empty = { id: "empty", upstream: { collab_id: "new" } };
  const directory = Object.assign(Object.create(null), { new: current, ["__proto__"]: earlier, empty });
  let reads = 0;
  const messages = ["new", "__proto__", "other", "new", "__proto__"].map((id, seq) => ({
    seq,
    get collab_id() { reads++; return id; },
  }));
  const history = messageHistory(messages);
  const rounds = history.timeline(current, directory);
  assert.deepEqual(rounds.map(({ round, entries }) => [round.id, entries.map((m) => m.seq)]), [
    ["new", [0, 3]], ["__proto__", [1, 4]], ["empty", []],
  ]);
  assert.equal(history.forRound("new"), rounds[0].entries);
  assert.equal(history.forRound("__proto__")[1], messages[4]);
  assert.deepEqual(history.forRound(), []);
  assert.deepEqual(history.timeline(earlier, Object.create(null)), [rounds[1]]);
  assert.equal(reads, messages.length);
});

test("message graphs retain the newest directed edges and only synthesize known external senders", () => {
  const active = { agent: "dsh", state: "working" };
  const participants = { dsh: active, kimi: { agent: "kimi", state: "left" } };
  const messages = [
    { id: "first", from: "user", to: "dsh" },
    { id: "reply", from: "dsh", to: "user" },
    { id: "hidden", from: "kimi", to: "dsh" },
    { id: "same", from: "dsh", to: "dsh" },
    { id: "unknown", from: "constructor", to: "dsh" },
    { id: "latest", from: "user", to: "dsh" },
  ];
  const { nodes, routes } = messageGraph(participants, messages);
  assert.deepEqual(nodes, [active, { agent: "user", external: true }]);
  assert.deepEqual(routes, [messages[1], messages[5]]);
  assert.deepEqual(Object.keys(participants), ["dsh", "kimi"]);
});

test("historical route names cannot collide with the delimiter in another participant ID", () => {
  const participants = Object.fromEntries(["a:b", "c", "a", "b:c"].map((agent) => [agent, { agent, state: "waiting" }]));
  const messages = [
    { id: "left", from: "a:b", to: "c" },
    { id: "right", from: "a", to: "b:c" },
    { id: "return", from: "c", to: "a:b" },
    { id: "latest", from: "a:b", to: "c" },
  ];
  const graph = messageGraph(participants, messages);
  assert.deepEqual(graph.routes, messages.slice(1));
  assert.ok(graph.hasRoute("c", "a:b"));
  assert.equal(graph.hasRoute("b:c", "a"), false);
});

test("2/3/4 participant positions follow row, triangle and inset grid", () => {
  const stage = { width: 100, height: 100 };
  const row = nodeCenters(2, stage);
  assert.equal(row[0].y, row[1].y);
  const triangle = nodeCenters(3, stage);
  assert.ok(triangle[0].y < triangle[1].y);
  const grid = nodeCenters(4, stage);
  assert.equal(grid.length, 4);
  assert.equal(new Set(grid.map((p) => `${p.x},${p.y}`)).size, 4);
  assert.deepEqual([...new Set(grid.map((p) => p.x))], [28, 72]);
  assert.deepEqual([...new Set(grid.map((p) => p.y))], [4, 48]);
});

test("graph layout pins the selected recording row when its event ID is missing or reused", () => {
  const stage = { width: 520, height: 340 };
  const peers = { a: { agent: "a" }, b: { agent: "b" } };
  for (const id of [undefined, null, "", 0, false, "reused"]) {
    const earlier = { from: "a", to: "b", seq: 1, id, type: "request" };
    const latest = { ...earlier, seq: 2, type: "result" };
    const graph = messageGraph(peers, [earlier, latest]);
    const layout = layoutGraph(graph, stage, earlier);
    assert.equal(layout.chips[0].m, earlier);
    assert.equal(layout.edges[0].m, latest);
  }
});

test("graph layout preserves an opened older chip without replacing its latest arrow or reading a missing center", () => {
  const stage = { width: 520, height: 340 };
  const peers = { a: { agent: "a" }, b: { agent: "b" } };
  const earlier = { from: "a", to: "b", seq: 1, id: "one", type: "request" };
  const latest = { ...earlier, seq: 2, id: "two", type: "result" };
  const graph = messageGraph(peers, [earlier, latest]);
  const layout = layoutGraph(graph, stage, earlier);
  assert.equal(layout.edges[0].m, latest);
  assert.equal(layout.edges[0].kind, "receipt");
  assert.equal(layout.chips[0].m, earlier);
  assert.equal(layoutGraph(graph, { width: 0, height: 0 }).edges.length, 0);
  assert.equal(layoutGraph({ ...graph, nodes: [peers.a] }, stage).edges.length, 0);
  for (let count = 0; count <= 16; count++) {
    const centers = nodeCenters(count, stage);
    assert.equal(centers.length, count);
    assert.ok(centers.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y)));
  }
});

test("default note and floater are compact and anchored to the top-right work area", () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1040 };
  const note = clampBounds({}, [primary], primary);
  assert.deepEqual(note, { x: 1380, y: 20, width: 520, height: 500 });
  const floater = clampBounds({}, [primary], primary, true);
  assert.deepEqual(floater, { x: 1580, y: 20, width: 320, height: 64 });
});
test("monitor removal returns an offscreen window to primary; negative monitor positions stay legal", () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1080 };
  const fallback = clampBounds(
    { x: 3500, y: 1800, width: 960, height: 700 },
    [primary],
    primary,
  );
  assert.ok(fallback.x >= 0 && fallback.x + fallback.width <= 1920);
  assert.ok(fallback.y + fallback.height <= 1080);
  const negative = { x: -1920, y: 0, width: 1920, height: 1080 };
  const kept = clampBounds(
    { x: -1500, y: 10, width: 960, height: 700 },
    [primary, negative],
    primary,
  );
  assert.equal(kept.x, -1500);
  const small = { x: -800, y: 0, width: 800, height: 600 };
  const fitted = clampBounds(
    { x: -700, y: 20, width: 1100, height: 900 },
    [small, primary],
    primary,
  );
  assert.ok(fitted.x >= small.x && fitted.x + fitted.width <= 0);
  assert.ok(fitted.y >= 0 && fitted.y + fitted.height <= small.height);
});
test("edge snapping requires a committed drag, and dock previews remain fully reachable", () => {
  const area = { x: -1707, y: 40, width: 1707, height: 1019 };
  const near = { x: -330, y: 160, width: 320, height: 64 };
  assert.equal(shouldDock(near, area, false), false);
  assert.equal(shouldDock(near, area, true), true);
  assert.equal(shouldDock({ ...near, x: -360 }, area, true), false);
  assert.deepEqual(dockBounds(near, area), {
    x: -23,
    y: 160,
    width: 45,
    height: 45,
  });
  assert.deepEqual(dockBounds(near, area, true), {
    x: -224,
    y: 160,
    width: 224,
    height: 45,
  });
  assert.equal(dockBounds({ ...near, y: 5000 }, area).y, 1014);
  assert.equal(dockBounds({ ...near, y: -400 }, area).y, 40);
});

test("drag feedback and release share the screen and sizing policy for the original mode", () => {
  assert.ok(Object.isFrozen(dockMetrics));
  const left = { id: 11, workArea: { x: -1707, y: 40, width: 1707, height: 1019 } };
  const right = { id: 22, workArea: { x: 0, y: 0, width: 1280, height: 900 } };
  const point = { x: -6, y: 160 };
  const bounds = { x: -35, y: 150, width: 320, height: 64 };
  const screen = {
    getDisplayNearestPoint(p) { assert.equal(p, point); return left; },
    getDisplayMatching(rect) { assert.equal(rect, bounds); return right; },
  };
  assert.deepEqual(dragPlacement(screen, true, point, bounds), { display: left, dock: true });
  assert.deepEqual(dragPlacement(screen, false, point, bounds), { display: right, dock: false });
  for (const preview of [false, true]) {
    const { width, height } = dockBounds(bounds, left.workArea, preview);
    assert.deepEqual(dockSize(preview), { width, height });
  }
});

test("compact native shape excludes corner pixels and keeps full center rows", () => {
  for (const [w, h, r] of [
    [320, 64, 16],
    [45, 45, 23],
    [224, 45, 23],
  ]) {
    const rows = roundedWindowShape(w, h, r);
    assert.equal(rows.length, h);
    assert.ok(rows[0].x > 0);
    assert.equal(rows[Math.floor(h / 2)].width, w);
    assert.deepEqual(
      rows.map((row) => row.width),
      rows.map((row) => row.width).reverse(),
    );
    for (const row of rows)
      assert.ok(row.width > 0 && row.x >= 0 && row.x + row.width <= w);
  }
});

test("detached ball uses cursor proximity to the monitor edge, independent of pill width", () => {
  const area = { x: -1700, y: 40, width: 1700, height: 1000 };
  assert.equal(inDockZone({ x: -48, y: 100 }, area), true);
  assert.equal(inDockZone({ x: -49, y: 100 }, area), false);
  assert.equal(inDockZone({ x: -1, y: 20 }, area), false);
  assert.equal(inDockZone({ x: 1, y: 100 }, area), false);
});

test("the preview and badges resolve the same declared states and historical fallback", () => {
  assert.ok(avatarStateNames.includes("paused"));
  assert.ok(avatarStateNames.includes("external"));
  for (const state of avatarStateNames) assert.ok(avatarStyle(state).label);
  for (const state of ["unlisted", "", "__proto__", "constructor", "toString"])
    assert.equal(avatarStyle(state), avatarStyle("working"));
  assert.equal(avatarStyle("working").label, "工作中");
  assert.equal(avatarStyle("paused").badge, "pause");
});

test("the avatar preview covers every current worker exactly once", () => {
  assert.deepEqual([...avatarAgents].sort(), [...workerKinds].sort());
});

test("the note chooses a single clock, with no running clock in replay or a hidden view", () => {
  const busy = { active: true, terminal: false, hasDelivery: true, longAt: 2400 };
  const compact = { floating: true, docked: true };
  const timing = (meta, activity = busy, visible = true) => presentationSchedule(meta, visible, activity);
  for (const meta of [{}, { floating: true }, compact, { ...compact, dockPreview: true }, { ...compact, dragging: true }]) {
    for (const paused of [timing(meta, busy, false), timing({ ...meta, replay: true })]) {
      assert.equal(paused.interval, undefined);
      assert.equal(paused.wakeAt, undefined);
    }
  }
  assert.deepEqual(timing({}), { view: "note", live: true, interval: 1000, wakeAt: undefined });
  assert.equal(timing({}, { ...busy, terminal: true }).interval, 60000);
  assert.equal(timing({}, { ...busy, active: false }).interval, 60000);
  assert.equal(timing({}, { active: false, hasDelivery: false }).interval, undefined);
  assert.equal(timing({ floating: true }, { ...busy, active: false }).interval, undefined);
  assert.equal(timing({ transitioning: true }, { ...busy, hasDelivery: false }).interval, undefined);
  assert.deepEqual(timing(compact), { view: "ball", live: false, interval: undefined, wakeAt: 2400 });
  for (const activity of [{ ...busy, terminal: true }, { ...busy, longAt: NaN }, { ...busy, longAt: undefined }])
    assert.equal(timing(compact, activity).wakeAt, undefined);
  for (const preview of [{ dockPreview: true }, { dragging: true }])
    assert.deepEqual(timing({ ...compact, ...preview }), { view: "ball", live: true, interval: 1000, wakeAt: undefined });
});

test("participant badges, status and compact wake time share the same clock and review gate", () => {
  const now = Date.parse("2026-11-04T00:01:00.000Z");
  const p = { agent: "kimi", state: "thinking", silent_since: "2026-11-04T00:00:00Z", updated_at: new Date(now).toISOString() };
  const active = { state: "active" };
  assert.equal(longThinkingAt(p, 60), now);
  assert.equal(longThinkingAt({ ...p, state: "tool" }, 60), undefined);
  assert.equal(longThinkingAt(undefined, 60), undefined);
  assert.deepEqual(participantPresentation(p, active, null, now - 1, 60),
    { state: "thinking", status: "思考中 · 00:59" });
  assert.deepEqual(participantPresentation(p, active, null, now, 60),
    { state: "long", status: "思考较久 · 01:00" });
  assert.equal(participantPresentation({ ...p, inferred: false }, active, null, now, 60).status, "思考中 · 01:00");
  assert.equal(participantPresentation({ ...p, silent_since: undefined }, active, null, now, 60).status, "思考中 · 00:00");
  assert.equal(participantPresentation({ ...p, state: "suspected_stall" }, active, null, now, 60).status, "无响应 · 60 秒");
  assert.equal(participantPresentation(p, { state: "awaiting_review" }, null, now, 60).status, "等待用户验收");
  assert.equal(participantPresentation(p, { state: "stopped" }, null, now, 60).status, "本轮已停止");
  assert.equal(participantPresentation({ agent: "bridge", external: true }, { state: "done" }, null, now, 60).status, "本地入口");
});

test("structured round titles become text only in the note and leave raw task failures intact", () => {
  const title = Object.freeze({ name: "<b>title</b>", toString: null });
  const error = Object.freeze({ cause: "historical", toString: null });
  const event = (seq, type, data) => Object.freeze({
    seq, id: String(seq), type, collab_id: "record", time: "then", epoch: 1, task_id: "job", data: Object.freeze(data),
  });
  const start = event(1, "collaboration.started", { title });
  const rows = [
    start,
    event(2, "task.queued", { to: "dsh", message_type: "request" }),
    event(3, "task.failed", { error }),
    event(4, "result.notification_failed", { error }),
    event(5, "message.sent", { body: "still visible" }),
  ];
  for (const model of [project(emptyModel(), rows), rows.reduce((v, e) => project(v, [e]), emptyModel())]) {
    const round = model.collaborations.record;
    assert.equal(round.title, JSON.stringify(title));
    assert.equal(round.tasks.job.error, error);
    assert.equal(round.notification_failures[0].error, error);
    assert.equal(model.messages.at(-1).body, "still visible");
  }
  assert.equal(start.data.title, title);
});

test("recorded timestamps share local labels without treating missing data as the Unix epoch", () => {
  for (const value of [null, undefined, "", false, 0, [0], { toString: null }, "invalid"]) {
    assert.deepEqual(journalTimestamp(value), { attributes: {}, full: "时间未知", clock: "时间未知" });
  }
  for (const dateTime of ["1970-01-01T00:00:00Z", "2026-01-02T03:04:05Z", "2026-12-30T23:59:59-05:00"]) {
    const date = new Date(dateTime);
    const full = date.toLocaleString("zh-CN");
    assert.deepEqual(journalTimestamp(dateTime), {
      attributes: { dateTime, title: full }, full, clock: date.toLocaleTimeString("zh-CN"),
    });
  }
});

test("participant clocks may fall back to the update, but a missing command start stays unknown", () => {
  const time = "2026-12-04T10:00:05.000Z";
  const now = Date.parse(time) + 2000;
  for (const value of [{ toString: null }, [time], "invalid"]) {
    const p = { agent: "dsh", state: "thinking", silent_since: value, updated_at: time };
    assert.equal(longThinkingAt(p, 60), now + 58_000);
    assert.match(participantPresentation(p, undefined, undefined, now, 60).status, /00:02/);
    assert.equal(commandRuntime({ started_at: value, time }, now), "用时未知");
    assert.equal(commandRuntime({ time: value }, now), "用时未知");
    assert.equal(commandRuntime({ time }, NaN), "用时未知");
  }
});

test("command runtime uses the projected start and clamps future timestamps", () => {
  const time = "2026-12-04T10:00:04.200Z";
  const now = Date.parse("2026-12-04T10:00:07.150Z");
  assert.equal(commandRuntime({ time, started_at: "2026-12-04T10:00:00.000Z" }, now), "已运行 7 秒");
  assert.equal(commandRuntime({ time }, now), "用时未知");
  assert.equal(commandRuntime({ started_at: time }, now - 4000), "已运行 0 秒");
});

test("history navigation metadata alone cannot hide an event-only bootstrap", () => {
  const page = { replay: true, browsingHistory: false };
  const update = {
    type: "bootstrap", connected: false, replay: true, history: { has_older: false },
    events: [{ seq: 1, type: "collaboration.started", collab_id: "recording", epoch: 1 }],
  };
  const { model } = prepareFeedUpdate(update, page)(emptyCollaborationView());
  assert.deepEqual(model.order, ["recording"]);
});

test("only full event logs auto-follow the latest round, even if a directory arrives before detail", () => {
  const page = { selected: null, replay: false, browsingHistory: false };
  const index = { items: [{ id: "row", state: "active", epoch: 1 }] };
  const bootstrap = { type: "bootstrap", selected: null, connected: true, replay: false, events: [] };
  const apply = (input) => prepareFeedUpdate(input, page)(emptyCollaborationView());
  const events = [{ type: "collaboration.started", collab_id: "recording", epoch: 1, seq: 1 }];
  for (const replay of [true, false]) {
    const view = apply({ ...bootstrap, replay, events });
    assert.equal(view.selected, undefined);
    assert.equal(view.model.order.at(-1), "recording");
  }
  const directory = prepareFeedUpdate({ type: "history-index", index, index_offset: 0 }, page);
  for (const view of [
    apply(bootstrap),
    apply({ ...bootstrap, selected: "row" }),
    apply({ ...bootstrap, collaboration: null, history: { events: [] } }),
    apply({ ...bootstrap, selected: "row", collaborations: index }),
  ]) {
    const pending = directory(view);
    assert.equal(pending.selected, null);
    assert.deepEqual(pending.model.order, ["row"]);
  }
});

test("only the same command query can retire its error, even after a synchronous read failure", async () => {
  const target = { collaboration: "round", task: 0, before: 20, stack: [undefined] };
  const notices = [];
  const commits = [];
  let calls = 0;
  const reads = createCommandReads({
    request() {
      if (!calls++) throw new Error("page failed");
      return { events: [] };
    },
  }, update => commits.push(update), message => {
    notices.push(message);
    return () => notices.push("dismissed");
  });
  await reads.load(target);
  assert.deepEqual(commits, []);
  for (const change of [{ task: "0" }, { collaboration: "elsewhere" }, { before: 10 }])
    await reads.load({ ...target, ...change });
  assert.deepEqual(notices, ["page failed"]);
  await reads.load(target);
  await reads.load(target);
  assert.deepEqual(notices, ["page failed", "dismissed"]);
  const view = emptyCollaborationView();
  assert.equal(commits.at(-1)(view), view);
  const page = commits.at(-1)({ ...view, selected: "round" }).commandPage;
  assert.deepEqual(page, { ...target, oldest: undefined, hasOlder: false, commands: {} });
});

test("a retired command read never publishes or releases its successor after a failed cancellation", async () => {
  const target = { collaboration: "round", task: "task", stack: [] };
  for (const reject of [false, true]) {
    const pending = [];
    const calls = [];
    const commits = [];
    const reads = createCommandReads({
      request(method, params) {
        calls.push([method, params]);
        if (method === "cancelTaskEvents") throw new Error("receiver closed");
        const operation = Promise.withResolvers();
        pending.push(operation);
        return operation.promise;
      },
    }, update => commits.push(update), assert.fail);
    const first = reads.load(target);
    await reads.cancel();
    const next = reads.load(target);
    if (reject) pending[0].reject(new Error("stale"));
    else pending[0].resolve({ events: [] });
    await first;
    assert.equal(commits.length, 0);
    const duplicate = reads.load(target);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[1], ["cancelTaskEvents", { read_id: calls[0][1].read_id }]);
    assert.notEqual(calls[2][1].read_id, calls[0][1].read_id);
    pending[1].resolve({ events: [] });
    await Promise.all([next, duplicate]);
    assert.equal(commits.length, 1);
  }
});

test("a command retry keeps its original page, releases the first buffer and stops at two attempts", async () => {
  const target = { task: 0, collaboration: "c", before: 12, stack: [undefined] };
  const rows = Array.from({ length: 101 }, (_, i) => ({
    task_id: 0, collab_id: "c", type: "command.completed", seq: 20 + i, id: "e" + i, data: { id: "command" + i },
  }));
  const replies = [];
  const errors = [];
  const commits = [];
  const reads = createCommandReads({
    request(method, params) {
      replies.push({ method, ...params });
      if (replies.length <= 2) reads.capture(rows);
      return { events: [] };
    },
  }, update => commits.push(update), message => {
    errors.push(message);
    return () => errors.pop();
  });
  await reads.load(target);
  assert.deepEqual(commits, []);
  assert.equal(replies.length, 2);
  assert.match(errors[0], /命令持续更新/);
  await reads.load(target);
  assert.deepEqual(errors, []);
  assert.equal(commits.length, 1);
  assert.equal(new Set(replies.map(query => query.read_id)).size, 3);
  for (const { read_id, ...query } of replies)
    assert.deepEqual(query, { method: "taskEvents", task_id: 0, collab_id: "c", before: 12 });
});

test("the feed keeps compact metadata and preserves current commands across same-page bootstraps", () => {
  let view = emptyCollaborationView();
  const page = { selected: "live", browsingHistory: true, replay: false };
  const update = (s) => { view = prepareFeedUpdate(s, page, 900)(view); };
  const history = { before: 23, has_older: true, can_newer: true };
  const snapshot = {
    type: "bootstrap", cursor: 28, selected: "live", replay: false, connected: true,
    floating: true, presentationRevision: 3, index_offset: 4,
    collaborations: { items: [{ id: "live" }], has_more: true },
    collaboration: { id: "live", artifacts: [], participants: {}, tasks: {} },
    history: { ...history, events: [{ type: "native.ignored", seq: 21, raw: "not retained" }] },
  };
  update(snapshot);
  assert.deepEqual(view.meta, {
    connected: true, replay: false, floating: true, presentationRevision: 3,
    snapshotCursor: 28, indexOffset: 4, hasMoreCollaborations: true, history,
  });
  const event = { type: "command.started", collab_id: "live", task_id: "t", seq: 19, data: { command: "build" } };
  update({ type: "command-events", events: [event] });
  const { commands } = view.model;
  assert.equal(Object.values(commands)[0].command, "build");
  const commandPage = { commands, task: "t", collaboration: "live" };
  view = { ...view, commandPage };
  update(snapshot);
  assert.equal(view.commandPage, commandPage);
  assert.equal(view.model.commands, commands);
  const displayed = view.model.messages;
  update({ type: "events", events: [{ ...event, type: "message.sent", seq: 29, data: { body: "new" } }] });
  assert.deepEqual(view.model.messages, displayed);
  assert.equal(view.model.cursor, 29);
  assert.equal(view.meta.snapshotCursor, 28);
  update({ type: "history-index", index: { items: [{ id: "other" }] }, index_offset: 0 });
  assert.equal(view.meta.hasMoreCollaborations, false);
  assert.equal(view.meta.indexOffset, 0);
  assert.deepEqual(view.model.order, ["other", "live"]);
  update({ type: "connection", connected: false });
  update({ type: "drag", dragging: true });
  assert.equal(view.meta.connected, false);
  assert.equal(view.meta.floating, true);
  assert.equal(view.meta.dragging, true);
  assert.equal(view.meta.presentationRevision, 3);
  assert.equal("collaborations" in view.meta, false);
  update({ type: "bootstrap", selected: "live", replay: true, events: [event] });
  assert.equal(view.commandPage, null);
  assert.notEqual(view.model.commands, commands);
  assert.equal("events" in view.meta, false);
  assert.equal(view.meta.history, undefined);
});

test("timeline controls use a live trim anchor only on the latest page", () => {
  const pages = (liveFloor, history) =>
    messagePageControls("c", liveFloor, { replay: false, history }).map(({ page }) => page);
  const older = { direction: "older" };
  const anchor = { ...older, anchor: { collab_id: "c", before: 98 } };
  assert.deepEqual(pages(undefined), [undefined, undefined, undefined]);
  assert.deepEqual(pages(98), [anchor, undefined, undefined]);
  assert.deepEqual(pages(undefined, { has_older: true }), [older, undefined, undefined]);
  assert.deepEqual(pages(98, { has_older: true }), [anchor, undefined, undefined]);
  const history = { before: 24, has_older: true, can_newer: true };
  assert.deepEqual(pages(98, history), [older, { direction: "newer" }, { direction: "latest" }]);
  assert.deepEqual(pages(98, { ...history, has_older: false }), [
    undefined, { direction: "newer" }, { direction: "latest" },
  ]);
  assert.deepEqual(messagePageControls("c", 98, { replay: true, history }), []);
});

test("member history reads backward only as far as the latest twelve matches in this round", () => {
  const agent = "__proto__";
  const stale = {
    collab_id: "c",
    get from() { assert.fail("scanned beyond the visible history"); },
  };
  const related = Array.from({ length: 12 }, (_, seq) => ({
    collab_id: "c", seq,
    from: seq % 2 ? agent : "user",
    to: seq % 3 === 0 || seq % 2 === 0 ? agent : "kimi",
  }));
  const history = messageHistory([
    stale,
    ...related,
    { collab_id: "c", from: "dsh", to: "user" },
    { collab_id: "other", from: agent, to: "user" },
  ]);
  const visible = history.recentForAgent("c", agent);
  assert.deepEqual(visible, related.toReversed());
  assert.equal(visible[0], related.at(-1));
  assert.equal(history.forRound("c")[0], stale);
  assert.deepEqual(history.recentForAgent("missing", agent), []);
  assert.deepEqual(history.recentForAgent("other", "dsh"), []);
});

test("replay cannot route structured envelope keys into an existing round or poison its cursor", () => {
  const start = { id: "start", type: "collaboration.started", collab_id: "round", seq: 1, time: "then" };
  const initial = project(emptyModel(), [start]);
  const bad = { toString: null };
  const rows = [
    null,
    { ...start, seq: "100", type: "collaboration.stopped" },
    { ...start, seq: Infinity, type: "collaboration.stopped" },
    { ...start, seq: 2, type: "collaboration.stopped", collab_id: ["round"] },
    { ...start, seq: 3, type: "collaboration.stopped", collab_id: bad },
    { ...start, seq: 4, type: ["collaboration.stopped"] },
    { ...start, seq: 5, type: bad },
    { ...start, seq: 6, type: "artifact.delivered", id: bad, data: { path: "spoof" } },
    { ...start, seq: 7, id: 2, type: "message.sent", time: bad, task_id: bad, data: { body: "kept" } },
    { ...start, seq: 8, id: false, type: "message.sent", data: { body: "tail" } },
  ];
  const last = rows.slice(-2);
  const full = project(initial, rows);
  const each = rows.reduce((view, event) => project(view, [event]), initial);
  assert.deepEqual(each, full);
  assert.equal(full.cursor, 8);
  assert.equal(full.collaborations.round.state, "active");
  assert.deepEqual(full.collaborations.round.artifacts, []);
  assert.deepEqual(full.messages.map(({ id, body }) => [id, body]), [[2, "kept"], [false, "tail"]]);
  assert.equal(full.messages[0].task_id, null);
  assert.equal(full.messages[0].time, "");
  assert.equal(last[0].time, bad);
  assert.equal(last[0].task_id, bad);
  const history = hydrateSnapshot({
    collaboration: initial.collaborations.round, cursor: 8, history: { events: rows },
  });
  assert.deepEqual(history.messages, full.messages);
  assert.equal(initial.cursor, 1);
});

test("a missing retry link never hides an unidentified pending or failed task", () => {
  const done = { id: "finished", to: "dsh", state: "completed" };
  const pending = { to: "kimi", state: "running" };
  const failed = { to: "kimi", state: "failed" };
  for (const retry_of of [undefined, null, [], {}, "undefined", "null"]) {
    const status = completionStatus({ done: { ...done, retry_of }, pending, failed });
    assert.equal(status.ready, false);
    assert.equal(status.pending, 1);
    assert.deepEqual(status.failed, [failed]);
    assert.deepEqual(status.agents.kimi, { pending: 1, failed: 1 });
  }
  for (const id of [0, "", false, "undefined", "__proto__"]) {
    const tasks = { [id]: { ...failed, id }, done: { ...done, retry_of: id } };
    assert.equal(completionStatus(tasks).ready, true);
    if (typeof id !== "string") {
      tasks.done.retry_of = String(id);
      assert.equal(completionStatus(tasks).ready, false);
    }
  }
});

test("malformed recipients cannot borrow an agent's completion counts or remove a blocker", () => {
  const done = { id: "done", to: "dsh", state: "completed" };
  for (const to of [null, undefined, ["dsh"], { toString: null }, true, 0]) {
    const pending = { id: "running", to, state: "running" };
    const failed = { id: "failed", to, state: "failed" };
    const status = completionStatus({ done, pending, failed });
    assert.equal(status.ready, false);
    assert.equal(status.pending, 1);
    assert.deepEqual(status.failed, [failed]);
    assert.deepEqual(Object.keys(status.agents), ["dsh"]);
    assert.deepEqual(status.agents.dsh, { pending: 0, failed: 0 });
  }
});

test("a native thought owns its clock after silence without erasing explicit legacy times", () => {
  const agent = "antigravity";
  const epoch = Date.parse("2026-11-04T00:00:00Z");
  const at = seconds => new Date(epoch + seconds * 1000).toISOString();
  const event = (seq, type, data, seconds) => Object.freeze({
    seq, id: String(seq), collab_id: "clock", agent, type, data: Object.freeze(data), time: at(seconds),
  });
  const before = [
    event(1, "collaboration.started", {}, 0),
    event(2, "participant.joined", { agent }, 0),
    event(3, "agent.state", {
      state: "suspected_stall", inferred: true, silent_since: at(0), silent_ms: 61000,
      historical_p95_ms: 60000, extension: "legacy",
    }, 61),
  ];
  const stalled = project(emptyModel(), before);
  const member = model => model.collaborations.clock.participants[agent];
  const status = model => participantPresentation(member(model), model.collaborations.clock, null, epoch + 85000, 60).status;
  for (const explicit of [false, true]) {
    const thought = event(4, "agent.state", {
      state: "thinking", inferred: false, ...(explicit && { silent_since: at(75) }),
    }, 80);
    const resumed = project(stalled, [thought]);
    assert.deepEqual(resumed, project(emptyModel(), [...before, thought]));
    assert.equal(status(resumed), explicit ? "思考中 · 00:10" : "思考中 · 00:05");
    assert.equal(member(resumed).silent_ms, undefined);
    assert.equal(member(resumed).historical_p95_ms, undefined);
    assert.equal(member(resumed).extension, "legacy");
    assert.equal(status(stalled), "无响应 · 85 秒");
    assert.equal(member(stalled).silent_ms, 61000);
  }
});

test("live command timing belongs to the latest observation of this attempt", () => {
  const base = Date.parse("2026-11-04T00:00:00Z");
  const at = n => new Date(base + 1000 * n).toISOString();
  const event = (seq, type, data = {}, seconds = seq) => ({
    id: "e" + seq, seq, collab_id: "c", agent: "dsh", task_id: 0, type, data, time: at(seconds),
  });
  const rows = [
    event(1, "collaboration.started"), event(2, "task.queued", { to: "dsh" }),
    event(3, "task.running"), event(4, "command.started", { id: "a", command: "first" }),
    event(5, "command.started", { id: "b", command: "second" }),
    event(6, "command.updated", { id: "a", summary: "last observation" }),
  ];
  const before = project(emptyModel(), rows);
  const original = structuredClone(before.collaborations.c);
  const live = model => runningCommands(model.commands, model.collaborations.c).get("dsh");
  const command = live(before);
  const sparse = project(emptyModel(), [...rows.slice(0, 3),
    event(4, "command.updated", { id: "partial", attempt: 2, run: 1 })]);
  const unknown = live(sparse);
  assert.equal(commandRuntime(unknown, base + 15000), "用时未知");
  assert.equal(commandStatus(unknown, sparse.collaborations.c, base + 15000), "执行中 · 用时未知");
  assert.equal(command.command, "first");
  assert.equal(commandStatus(command, original, base + 15000), "执行中 · 已运行 11 秒");
  const completed = project(before, [event(7, "command.completed", { id: "a", exit_code: 0 })]);
  assert.equal(live(completed).command, "second");
  assert.equal(commandStatus(Object.values(completed.commands)[0], original, base + 15000), "exit 0 · 已结算");

  for (const stop of [
    event(7, "task.completed"), event(7, "task.failed"), event(7, "task.cancelled"),
    event(7, "collaboration.stopped"), event(7, "collaboration.state", { state: "done" }),
    event(7, "task.retrying", { retry_count: 1 }, 6),
  ]) {
    const after = project(before, [stop]);
    assert.equal(after.commands, before.commands);
    assert.equal(live(after), undefined);
    const round = structuredClone(after.collaborations.c);
    for (const now of [base + 15000, base + 30000]) {
      assert.equal(commandStatus(command, round, now), "未记录结束 · 最后观测时已运行 2 秒");
      assert.equal(commandStatus(live(completed), round, now), "未记录结束状态");
    }
    assert.equal(command.summary, "last observation");
    assert.equal(command.finished, false);
    if (stop.type !== "task.retrying") continue;
    const latest = event(8, "command.started", { id: "c", command: "resumed" }, 6);
    const resumed = project(after, [latest]);
    assert.equal(live(resumed).command, "resumed");
    const cold = hydrateSnapshot({ collaboration: round, cursor: stop.seq });
    assert.equal(live({ ...cold, commands: before.commands }), undefined);
    assert.equal(live(project(cold, [latest])).command, "resumed");
  }
  assert.deepEqual(before.collaborations.c, original);
});

test("command presentation preserves sparse history and rejects mismatched owners", () => {
  const command = {
    seq: 8, id: "legacy", collab_id: "c", agent: "constructor", task_id: 0,
    time: "2026-11-04T00:00:05Z", started_at: "2026-11-04T00:00:01Z",
  };
  const select = (task, id = "c") => runningCommands({ tool: command }, {
    id, state: "active", tasks: task ? { 0: task } : {},
  }).get("constructor");
  assert.equal(select(), command);
  const task = { id: 0, state: "running", to: "constructor" };
  assert.equal(select(task), command);
  assert.equal(select(task, "other"), undefined);
  assert.equal(select({ ...task, id: "0" }), undefined);
  assert.equal(select({ ...task, to: "different" }), undefined);
  const old = { ...task, state: "retrying", updated_at: "2026-11-04T00:00:06Z" };
  assert.equal(select(old), undefined);
  assert.equal(select({ ...old, updated_at: "unknown" }), command);
  assert.equal(select({ ...old, retry_seq: 7 }), command);
  assert.equal(select({ ...old, retry_seq: 9 }), undefined);
});

test("handoff navigation keeps the displayed version and never treats an old plain path as current", () => {
  const old = { path: "handoff.json", event_id: "1" };
  const second = { path: old.path, sha256: "two", event_id: "2" };
  const latest = { path: "handoff-current.json", sha256: "three", event_id: "3" };
  const c = { handoff: latest, handoff_history: [old, second] };
  assert.equal(handoffVersions(c, latest).older, second);
  assert.equal(handoffVersions(c, { ...second }).index, 1);
  assert.equal(handoffVersions(c, second).latest, latest);
  assert.equal(handoffVersions(c, old).unavailable, true);
  assert.equal(handoffVersions({ handoff: old }, old).unavailable, false);
});

test("only legacy directory labels add an unclassified project hint, without changing the title", () => {
  const row = { id: "old", title: "早期合作" };
  for (const project_id of ["", undefined, null]) {
    assert.equal(historyTitle({ ...row, project_id }), "早期合作 · 未归类");
  }
  for (const project_id of [" ", "custom", "未归类"]) {
    assert.equal(historyTitle({ ...row, project_id }), "早期合作");
  }
  assert.equal(collaborationTitle(row), "早期合作");
});
