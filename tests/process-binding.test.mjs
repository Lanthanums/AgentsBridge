import test from "node:test";
import assert from "node:assert/strict";
import { processAncestors } from "../native/process-tree.mjs";
import { createBridgeAccess } from "../src/bridge/bridge-access.mjs";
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
    chain: [100, 200],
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
    chain: [100, 200],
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
  assert.equal(ancestry.chain.at(-1), 40);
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
