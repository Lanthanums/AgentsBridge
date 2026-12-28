import { defineRpcPeer, writeFrames as write } from "./rpc-peer.mjs";

function ordered() {
  return (request) => {
    if (request.id === undefined) return;
    const reply = (result) => write({ id: request.id, result });
    if (request.method === "initialize") return reply({});
    if (request.method === "thread/start") return reply({ thread: { id: "fixture-thread" } });
    if (request.method === "model/list") return reply({ data: [{ model: "fixture" }] });
    if (request.method === "turn/start") {
      for (const [id, totalTokens] of [["earlier", 999], ["current", 11]]) {
        const target = { threadId: "fixture-thread", turnId: id };
        write({ method: "item/agentMessage/delta", params: { ...target, delta: id } });
        write({ method: "thread/tokenUsage/updated", params: {
          ...target, tokenUsage: { last: {
            totalTokens, cumulative: { session_id: "unverified", tokens: 110 }, source: "other origin",
          } },
        } });
        write({
          method: "turn/completed",
          params: {
            threadId: "fixture-thread",
            turn: { id, status: "completed", items: [] },
          },
        });
      }
      write({ method: "item/agentMessage/delta", params: {
        threadId: "fixture-thread", turnId: "current", delta: "late-current",
      } });
      write({ method: "thread/tokenUsage/updated", params: {
        threadId: "fixture-thread", turnId: "current", tokenUsage: { last: { totalTokens: 777 } },
      } });
      reply({ turn: { id: "current" } });
    }
    if (request.method === "turn/interrupt") reply({});
  };
}

function settings({ threadId, initialModel, threadModel }, args) {
  const startup = { args: args.slice(0, 2), order: [] };
  const models = [
    { model: "model-a", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
    { model: "model-b", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
  ];
  let currentModel = initialModel || threadModel || "model-a";
  let nextTurn = 0;
  let hold;
  let lastRequest;
  function accept(id, params) {
    currentModel = params.model || currentModel;
    const turn = { id: "turn-" + ++nextTurn, status: "completed", items: [
      { type: "agentMessage", text: currentModel + ":" + (params.effort || "") },
    ] };
    write({ id, result: { turn: { id: turn.id } } });
    if (params.input[0].text === "invalid-text")
      turn.items[0].text = { changed: true };
    if (params.input[0].text === "invalid-delta")
      write({ method: "item/agentMessage/delta", params: { threadId, turnId: turn.id, delta: 12 } });
    if (params.input[0].text === "invalid-exit")
      write({ method: "item/completed", params: { threadId, turnId: turn.id,
        item: { type: "commandExecution", id: "command", exitCode: "0", aggregatedOutput: "ADAPTER_TOOL_OK" },
      } });
    if (params.input[0].text === "usage on failure") {
      write({ method: "thread/tokenUsage/updated", params: {
        threadId, turnId: turn.id, tokenUsage: { last: { totalTokens: 47 }, total: { totalTokens: 3047 } },
      } });
      turn.status = "failed";
    }
    if (params.input[0].text === "malformed-usage")
      write({ method: "thread/tokenUsage/updated", params: {
        threadId, turnId: turn.id, tokenUsage: { last: { totalTokens: "5" } },
      } });
    if (params.input[0].text === "request-as-completion")
      write({ id: 0, method: "turn/completed", params: { threadId, turn: {
        ...turn, items: [{ type: "agentMessage", text: "request" }],
      } } });
    write({ method: "turn/completed", params: { threadId, turn } });
  }
  return ({ id, method, params }) => {
    const reply = (result) => write({ id, result });
    switch (method) {
      case "initialize":
        startup.initialize = params;
        startup.order.push(method);
        return reply({});
      case "initialized":
        startup.order.push(method);
        return;
      case "thread/start":
        startup.thread = params;
        startup.order.push(method);
        return reply({ thread: { id: threadId, model: threadModel }, model: initialModel });
      case "fixture/startup":
        return reply(startup);
      case "model/list":
        return reply({ data: models });
      case "turn/start":
        lastRequest = params;
        if (params.input[0].text === "hold") {
          hold = { id, params };
          return;
        }
        if (params.input[0].text === "reject")
          return write({ id, error: { code: -32001, message: "fixture rejected turn" } });
        return accept(id, params);
      case "fixture/last-turn":
        return reply(lastRequest);
      case "fixture/release":
        accept(hold.id, hold.params);
        return reply({});
    }
  };
}

export const codexPeer = defineRpcPeer(import.meta, { ordered, settings });
