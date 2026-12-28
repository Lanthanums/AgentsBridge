import test from "node:test";
import childProcess from "node:child_process";
import assert from "node:assert/strict";
import { replaceBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { processAncestors, processPresence } from "../native/process-tree.mjs";
import { createBridgeAccess } from "../src/bridge/bridge-access.mjs";
import { waitForFixtureExit } from "./fixtures/process-exit.mjs";

test("process binding separates observed ancestors from a missing parent tombstone", async () => {
  const snapshot = async () => [
    {
      ProcessId: 100,
      ParentProcessId: 200,
      CreatedUtc: "2026-11-06T03:29:45.0000020Z",
    },
    {
      ProcessId: 200,
      ParentProcessId: 300,
      CreatedUtc: "2026-11-06T03:29:45.0000010Z",
    },
  ];
  assert.deepEqual(await processAncestors(100, { snapshot }), {
    chain: (await snapshot()).slice(0, 2),
    unverifiedParent: 300,
  });
  await assert.rejects(
    processAncestors(999, { snapshot }),
    /PARENT_PROCESS_NOT_ALIVE/,
  );
});
test("a recycled parent PID breaks a false cycle without becoming a trusted ancestor", async () => {
  const snapshot = async () => [
    {
      ProcessId: 100,
      ParentProcessId: 200,
      CreatedUtc: "2026-11-06T03:29:45.0000030Z",
    },
    {
      ProcessId: 200,
      ParentProcessId: 300,
      CreatedUtc: "2026-11-06T03:29:45.0000010Z",
    },
    {
      ProcessId: 300,
      ParentProcessId: 200,
      CreatedUtc: "2026-11-06T03:29:45.0000020Z",
    },
  ];
  assert.deepEqual(await processAncestors(100, { snapshot }), {
    chain: (await snapshot()).slice(0, 2),
    unverifiedParent: 300,
  });
});

test("a recorded host missing from the ancestry snapshot cannot grant a binding", async () => {
  const snapshot = async () => [{
    ProcessId: 200,
    ParentProcessId: 300,
    CreatedUtc: "2026-11-06T03:29:45.0000010Z",
  }];
  const collaboration = { id: "fixture", epoch: 1, state: "active" };
  const access = createBridgeAccess({
    get: () => collaboration,
    workerMcpBinding: () => assert.fail("an unverified host must not be queried for credentials"),
  }, { snapshot });
  access.observe({
    type: "process.started",
    data: { host_pid: 300 },
    collab_id: collaboration.id,
    epoch: collaboration.epoch,
    agent: "dsh",
  });
  await assert.rejects(access.bindProcess({ pid: 200, agent: "dsh" }), /MCP_MANAGED_PROCESS_CLOSED/);
});

test("binding discards an in-flight snapshot if its managed host registration changes", async () => {
  const { promise: pendingSnapshot, resolve: finishSnapshot } = Promise.withResolvers();
  const collaboration = { id: "fixture", epoch: 1, state: "active" };
  let replacementToken;
  const access = createBridgeAccess({
    get: () => collaboration,
    assertLive: (_current, epoch) => assert.equal(epoch, collaboration.epoch),
    workerMcpBinding: () => ({ pid: 300, token: replacementToken, delegate_depth: 0 }),
  }, { snapshot: () => pendingSnapshot });
  const managed = {
    type: "process.started",
    data: { host_pid: 300 },
    collab_id: collaboration.id,
    epoch: collaboration.epoch,
    agent: "dsh",
  };
  access.observe(managed);
  const binding = access.bindProcess({ pid: 200, agent: "dsh" }, "http://127.0.0.1");
  replacementToken = access.issue(collaboration, { epoch: collaboration.epoch, to: "dsh", hop: 0 });
  access.observe(managed);
  finishSnapshot([
    { ProcessId: 200, ParentProcessId: 300, CreatedUtc: "2026-11-06T03:29:45.0000020Z" },
    { ProcessId: 300, ParentProcessId: 0, CreatedUtc: "2026-11-06T03:29:45.0000010Z" },
  ]);
  await assert.rejects(binding, /MCP_MANAGED_PROCESS_CLOSED/);
});

test("process binding follows verified wrapper ancestry to the actual root", async () => {
  const snapshot = async () => Array.from({ length: 40 }, (_, index) => ({
    ProcessId: index + 1,
    ParentProcessId: index < 39 ? index + 2 : 0,
    CreatedUtc: "2026-11-06T03:29:45.0000010Z",
  }));
  const ancestry = await processAncestors(1, { snapshot });
  assert.equal(ancestry.chain.length, 40);
  assert.equal(ancestry.chain.at(-1).ProcessId, 40);
  assert.equal(ancestry.unverifiedParent, null);
});
test("invalid parent identities and ancestry cycles are rejected before granting a scope", async () => {
  await assert.rejects(processAncestors("100"), /INVALID_PARENT_PID/);
  await assert.rejects(
    processAncestors(1, {
      snapshot: async () => [
        {
          ProcessId: 1,
          ParentProcessId: 2,
          CreatedUtc: "2026-11-06T03:29:45.0000010Z",
        },
        {
          ProcessId: 2,
          ParentProcessId: 1,
          CreatedUtc: "2026-11-06T03:29:45.0000010Z",
        },
      ],
    }),
    /ANCESTRY_CYCLE/,
  );
});

test("only ESRCH confirms exit and invalid process markers cannot issue signals", (t) => {
  const probe = t.mock.method(process, "kill", (pid, signal) => {
    assert.equal(pid, 42);
    assert.equal(signal, 0);
    return true;
  });
  for (const invalid of [undefined, null, 0, -1, 0.5, NaN, "42", 2 ** 32 + 42])
    assert.equal(processPresence(invalid), "unknown");
  assert.equal(probe.mock.callCount(), 0);
  assert.equal(processPresence(42), "running");
  for (const code of ["ESRCH", "EPERM", "EACCES", undefined]) {
    probe.mock.mockImplementation(() => { throw Object.assign(new Error("probe"), { code }); });
    assert.equal(processPresence(42), code === "ESRCH" ? "exited" : "unknown");
  }
});

test("fixture exit polling cannot treat a denied probe as a delayed exit", async (t) => {
  let calls = 0;
  t.mock.method(process, "kill", () => {
    calls++;
    throw Object.assign(new Error("probe"), { code: calls === 1 ? "EPERM" : "ESRCH" });
  });
  await assert.rejects(waitForFixtureExit(42, 1000), /Cannot confirm fixture process state/);
  assert.equal(calls, 1);
  await waitForFixtureExit(42, 1000);
  assert.equal(calls, 2);
});

test("authentication exposes immutable worker scopes and revokes a whole collaboration before callbacks", () => {
  const access = createBridgeAccess({
    get: (id) => ({ id, epoch: 1 }),
    assertLive(collaboration, epoch) { assert.equal(collaboration.epoch, epoch); },
  });
  const issue = (id, to) => access.issue({ id }, { to, epoch: 1, hop: 2 });
  const auth = (token) => access.authenticate({ authorization: "Bearer " + token });
  const first = issue("a", "codex"), second = issue("a", "kimi"), other = issue("b", "dsh");
  const { scope, scopeSignal } = auth(first);
  assert.throws(() => { scope.agent = "kimi"; }, TypeError);
  assert.deepEqual(auth(first).scope, { collab_id: "a", epoch: 1, agent: "codex", hop: 2 });
  assert.equal(auth(second).scopeSignal, scopeSignal);
  assert.equal(auth(first).owner, false);
  assert.equal(auth(access.token).owner, true);
  assert.equal(auth(access.token).scope, undefined);
  assert.equal(access.authenticate({ origin: "https://example.invalid", authorization: "Bearer " + first }), null);
  let onAbort;
  scopeSignal.addEventListener("abort", () => {
    onAbort = [auth(first), auth(second)];
  });
  access.revoke("a");
  assert.deepEqual(onAbort, [null, null]);
  assert.equal(auth(other).scopeSignal.aborted, false);
  access.revoke("a");
  assert.equal(auth(access.token).owner, true);
  assert.equal(auth(other).scope.agent, "dsh");
});

test("a missing host PID is not the root of every unrelated process tree", async () => {
  const access = createBridgeAccess({
    get() { assert.fail("unrelated registrations cannot select a collaboration"); },
  }, {
    snapshot: async () => [{ ProcessId: 42, ParentProcessId: 0 }],
  });
  const binding = () => access.bindProcess({ pid: 42, agent: "dsh" }, "http://localhost");
  assert.equal(await binding(), null);
  for (const host_pid of [undefined, 0, "42", -1, 0.5, 0x100000000, null]) {
    access.observe({ type: "process.started", data: { host_pid }, collab_id: null });
    assert.equal(await binding(), null);
  }
  // A valid registration with missing collaboration identity must still deny access.
  access.observe({ type: "process.started", data: { host_pid: 42 }, collab_id: null });
  await assert.rejects(binding, /MCP_MANAGED_PROCESS_CLOSED/);
});

test("ancestry identities preserve the Windows PID range independently of signal targets", async () => {
  let snapshots = 0;
  const snapshot = async () => {
    snapshots++;
    return [{ ProcessId: 0xffffffff, ParentProcessId: 0 }];
  };
  await assert.rejects(processAncestors(0x100000000, { snapshot }), /INVALID_PARENT_PID/);
  assert.equal(snapshots, 0);
  assert.deepEqual(await processAncestors(0xffffffff, { snapshot }),
    { chain: [{ ProcessId: 0xffffffff, ParentProcessId: 0 }], unverifiedParent: null });
  assert.equal(processPresence(0xffffffff), "unknown");
});

test("binding rejects ambiguous process identities and malformed parent links", async () => {
  const child = { ProcessId: 100, ParentProcessId: 200, CreatedUtc: "2026-11-06T03:29:45.0000020Z" };
  const parent = { ProcessId: 200, ParentProcessId: 0, CreatedUtc: "2026-11-06T03:29:45.0000010Z" };
  for (const rows of [
    [child, parent, { ...child, ParentProcessId: 0 }],
    [child, parent, { ...parent, ParentProcessId: 300 }],
    [{ ...child, ProcessId: "100" }, parent],
    ...[undefined, null, -1, "200", "0", 1.5, NaN, 2 ** 32].map((ParentProcessId) =>
      [{ ...child, ParentProcessId }, parent]),
    ...["not a time", "2026-02-30T03:29:45.0000020Z", 123, "2026-11-06T03:29:45.000Z"].map((CreatedUtc) =>
      [{ ...child, CreatedUtc }, parent]),
  ]) {
    const access = createBridgeAccess({
      get() { assert.fail("an ambiguous chain must not request a credential"); },
    }, { snapshot: async () => rows });
    access.observe({ type: "process.started", data: { host_pid: 200 }, collab_id: "c", epoch: 1, agent: "dsh" });
    await assert.rejects(access.bindProcess({ pid: 100, agent: "dsh" }, "http://localhost"),
      /PROCESS_SNAPSHOT_INVALID|PROCESS_CREATION_TIME_UNAVAILABLE/);
  }
  assert.deepEqual(await processAncestors(100, { snapshot: async () => [
    child, parent, { ProcessId: 0, ParentProcessId: 0, CreatedUtc: null },
  ] }), { chain: [child, parent], unverifiedParent: null });
});

test("the native process reader validates singleton and list receipts before exposing them", {
  skip: process.platform !== "win32",
}, async (t) => {
  let stdout, reader;
  try {
    replaceBuiltin(t, childProcess, "execFile", (...args) => args.at(-1)(null, { stdout, stderr: "" }));
    reader = (await import(new URL("../native/process-tree.mjs?receipt", import.meta.url))).windowsProcessSnapshot;
  } finally {
    restoreBuiltins(t);
  }
  const row = { ProcessId: 7, ParentProcessId: 0, CreatedUtc: null, Name: null, WorkingSetSize: "21" };
  for (const valid of [row, [row], []]) {
    stdout = JSON.stringify(valid);
    assert.deepEqual(await reader(), Array.isArray(valid) ? valid : [valid]);
  }
  for (const invalid of [
    null, 3, {}, [row, null], { ...row, ParentProcessId: "0" },
    { ...row, Name: {} }, { ...row, CreatedUtc: false }, { ...row, KernelModeTime: [] },
  ]) {
    stdout = JSON.stringify(invalid);
    await assert.rejects(reader(), /PROCESS_SNAPSHOT_INVALID/);
  }
});

test("an unregistered diagnostic host cannot fall through to owner access after SDK filtering", async () => {
  for (const Name of ["jobhost.exe", "JOBHOST-" + "a".repeat(64) + ".EXE"]) {
    const access = createBridgeAccess({}, { snapshot: async () => [
      { ProcessId: 12, ParentProcessId: 13, CreatedUtc: "2026-12-27T01:00:00.0000001Z" },
      { ProcessId: 13, ParentProcessId: 0, CreatedUtc: "2026-12-27T01:00:00.0000000Z", Name },
    ] });
    await assert.rejects(access.bindProcess({ pid: 12, agent: "dsh" }), /UNREGISTERED_JOB_HOST/);
  }
});

test("each host lifetime revokes exactly its token and keeps the retired PID closed", async () => {
  const c = { id: "round", epoch: 1 };
  let birth = "2026-12-27T01:00:00.0000000Z";
  let token;
  const access = createBridgeAccess({
    get: () => c, assertLive() {},
    workerMcpBinding: () => ({ pid: 500, token, delegate_depth: 1 }),
  }, { snapshot: async () => [{ ProcessId: 500, ParentProcessId: 0, CreatedUtc: birth }] });
  const observe = () => access.observe({ type: "process.started", time: "2026-12-27T01:00:01.000Z",
    collab_id: c.id, epoch: 1, agent: "dsh", data: { host_pid: 500 } });
  const bind = () => access.bindProcess({ pid: 500, agent: "dsh" }, "local");
  const grant = (lifetime) => access.issue(c, { to: "dsh", epoch: 1, hop: 1 }, lifetime.signal);
  const auth = (value) => access.authenticate({ authorization: "Bearer " + value });
  const first = new AbortController();
  token = grant(first);
  const previous = token;
  observe();
  const pending = auth(previous);
  assert.equal((await bind()).token, previous);
  birth = "2026-12-27T01:00:00.0000001Z";
  await assert.rejects(bind(), /MCP_MANAGED_PROCESS_CLOSED/);
  const second = new AbortController();
  token = grant(second);
  observe();
  first.abort();
  assert.equal(pending.scopeSignal.aborted, true);
  assert.equal(auth(previous), null);
  assert.equal((await bind()).token, token);
  second.abort();
  assert.equal(auth(token), null);
  await assert.rejects(bind(), /MCP_MANAGED_PROCESS_CLOSED/);
  token = grant(new AbortController());
  observe();
  birth = "2026-12-27T01:00:03.0000000Z";
  await assert.rejects(bind(), /MCP_MANAGED_PROCESS_CLOSED/);
  birth = null;
  await assert.rejects(bind(), /MCP_MANAGED_PROCESS_CLOSED/);
});
