import { appendFileSync } from "node:fs";
import { defineRpcPeer, writeFrames as write } from "./rpc-peer.mjs";

function configuration(scenario) {
  const sessionId = "configuration-session";
  let model = "base";
  let effort = "low";
  let prompts = 0;
  const options = () => [
    { id: "model", currentValue: model, options: [{ value: "base" }, { value: "selected" }] },
    { id: "thinking", currentValue: effort, options: [{ value: "low" }, { value: "high" }] },
  ];
  const update = () => ({
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "config_option_update", configOptions: options() } },
  });
  return ({ id, method, params }) => {
    const reply = (result) => ({ id, result });
    switch (method) {
      case "initialize":
        if (scenario === "invalid-load")
          return write(reply({ protocolVersion: 1, agentCapabilities: { loadSession: "false" } }));
        if (scenario === "invalid-resume")
          return write(reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: [] } } }));
        return write(reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } }));
      case "session/new": {
        if (scenario === "unverified-startup") return write(reply({ configOptions: options() }));
        if (scenario === "empty-id") return write(reply({ sessionId: "" }));
        if (scenario === "blank-id") return write(reply({ sessionId: "   " }));
        if (scenario === "numeric-id") return write(reply({ sessionId: 42 }));
        if (scenario === "startup-early-options") {
          model = "selected";
          return write(update(), reply({ sessionId }));
        }
        if (scenario === "startup-modern-model") {
          return write(reply({ sessionId, models: {
            currentModelId: "old", availableModels: [{ modelId: "old", name: "Old" }],
          } }), update());
        }
        if (scenario === "modern-ack-loses-model") return write(reply({
          sessionId, configOptions: options(),
          models: { currentModelId: "selected", availableModels: [{ modelId: "selected" }] },
        }));
        const opened = reply({ sessionId, configOptions: options() });
        if (scenario === "startup-wrong-session") {
          const updateForAnotherSession = update();
          updateForAnotherSession.params.sessionId = "another-session";
          return write(opened, updateForAnotherSession);
        }
        if (scenario !== "startup-update") return write(opened);
        model = "selected";
        return write(opened, update());
      }
      case "session/set_config_option": {
        if (scenario === "modern-ack-loses-model") return write(reply({ configOptions: [] }));
        if (params.configId === "model") model = params.value;
        else effort = params.value;
        if (params.configId === "thinking" && scenario === "effort-reverts-model") model = "base";
        const configured = reply({ configOptions: options() });
        if ((params.configId === "thinking" && scenario === "notification-after-effort") ||
            (params.configId === "model" && scenario === "notification-after-model")) {
          model = "base";
          return write(configured, update());
        }
        if (params.configId === "thinking" && scenario === "notification-before-effort") {
          model = "base";
          const previous = update();
          model = "selected";
          return write(previous, configured);
        }
        return write(configured);
      }
      case "fixture/drift":
        model = "base";
        return write(update(), reply({}));
      case "fixture/prompt-count":
        return write(reply(prompts));
      case "session/prompt":
        prompts++;
        if (scenario === "request-as-update")
          return write({ id: "request", method: "session/update", params: { sessionId, update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: "request" },
          } } }, reply({ stopReason: "end_turn" }));
        return write(reply({ stopReason: "end_turn" }));
    }
  };
}

function prompt(recovery) {
  const sessionId = "fixture-session";
  const approvals = {};
  const requests = [];
  const update = (update) => ({ method: "session/update", params: { sessionId, update } });
  const text = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const tool = (toolCallId) => update({ sessionUpdate: "tool_call", toolCallId, title: toolCallId });
  const usage = (used) => update({ sessionUpdate: "usage_update", used, size: 1000 });
  const ask = (id, idToApprove = sessionId) => ({
    id, method: "session/request_permission",
    params: { sessionId: idToApprove, options: [{ kind: "allow_once", optionId: "once" }] },
  });
  return (request) => {
    const reply = (result) => ({ id: request.id, result });
    if (!request.method) {
      approvals[request.id] = request.error ?? request.result.outcome;
      return;
    }
    if (!request.method.startsWith("fixture/")) requests.push({ method: request.method, params: request.params });
    switch (request.method) {
      case "initialize":
        if (recovery === "load")
          return write(reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } }));
        if (recovery === "early-ack") write(text("before resume"));
        if (recovery === "foreign-init") {
          const foreign = text("other");
          foreign.params.sessionId = "other";
          write(foreign);
        }
        return write(reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } } }));
      case "session/new":
        return write(reply({ sessionId }));
      case "session/list":
        return write(reply({ sessions: [{ sessionId }] }));
      case "session/load":
        return write(reply({ sessionId }));
      case "session/resume":
        if (recovery === "proof" || recovery === "early-ack") return write(reply({}));
        if (recovery === "empty-ack") return write(update({}), reply({}));
        if (recovery === "invalid-modes")
          return write(text("history"), reply({ modes: { availableModes: { id: "yolo" } } }));
        if (recovery === "request-ack") return write({ ...text("request"), id: "ack" }, reply({}));
        if (recovery === "invalid-id") return write(text("history"), reply({ sessionId: false }));
        if (recovery === "config" || recovery === "refused-mode") return write(reply({
          configOptions: [{ id: "thinking", currentValue: "high" }],
          modes: { availableModes: [{ id: "yolo" }] },
        }));
        return write(text("history"), tool("history-tool"), usage(90), reply({}));
      case "session/set_config_option":
        return write(text("confirmation"), reply({}));
      case "session/set_mode":
        if (recovery === "refused-mode")
          return write({ id: request.id, error: { code: -32001, message: "fixture mode refused" } });
        return write(reply({}));
      case "fixture/requests":
        return write(reply(requests));
      case "fixture/idle":
        return write(ask("idle"), reply({}));
      case "fixture/approvals":
        return write(reply(approvals));
      case "session/prompt":
        if (request.params.prompt[0].text.includes("SESSION_ID_CHECK"))
          return write(ask("proof"), text("SESSION_ID_CHECK"), tool("verify"), usage(101), reply({ stopReason: "end_turn" }));
        if (request.params.prompt[0].text === "usage on failure")
          return write(reply({ stopReason: "max_tokens", usage: { totalTokens: 47 } }));
        if (request.params.prompt[0].text === "bad result") return write(reply({ stopReason: {} }));
        if (request.params.prompt[0].text === "invalid-exit")
          return write(update({ sessionUpdate: "tool_call_update", status: "completed",
            exit_code: "0", rawOutput: "ADAPTER_TOOL_OK" }), reply({ stopReason: "end_turn" }));
        if (request.params.prompt[0].text === "bad content")
          return write(text({ value: "not a delta" }), reply({ stopReason: "end_turn" }));
        if (request.params.prompt[0].text === "pin approvals")
          return write(text("before"), ask("active"), ask("other", "other"), reply({ stopReason: "end_turn" }));
        if (request.params.prompt[0].text === "invalid permissions") {
          const always = { kind: "allow_always", optionId: "persistent" };
          const malformed = [undefined, "  ", 17, "persistent"].map((optionId, index) => ({
            ...ask("invalid-" + index), params: { sessionId, options: [
              { kind: "allow_once", optionId }, always,
            ] },
          }));
          return write(...malformed, reply({ stopReason: "end_turn" }));
        }
        if (request.params.prompt[0].text === "permission options") {
          const always = { kind: "allow_always", optionId: "always" };
          const both = ask("both");
          both.params.options.unshift(always);
          const fallback = ask("only-always");
          fallback.params.options = [always];
          return write(both, fallback, reply({ stopReason: "end_turn" }));
        }
        if (request.params.prompt[0].text === "wait for shutdown")
          return write(text("ready"));
        if (request.params.prompt[0].text === "wrong-session update") {
          const foreign = text("unverified");
          foreign.params.sessionId = "another-session";
          return write(foreign, text("never visible"), reply({ stopReason: "end_turn" }));
        }
        return write(
          ask("active"),
          ask("other", "another-session"),
          text("current"),
          tool("current-tool"),
          usage(11),
          reply({ stopReason: "end_turn", usage: {
            totalTokens: 7, cumulative: { session_id: "unverified", tokens: 70 }, cost_issues: [{ amount: -8 }],
          } }),
          text("after-response"),
          tool("after-tool"),
          usage(100),
          ask("after"),
        );
      case "session/cancel":
        return write(ask("after-cancel"), text("after cancel"));
    }
  };
}

function sessions(scenario) {
  let pages = 0;
  return ({ id, method, params }) => {
    const response = { jsonrpc: "2.0", id };
    if (method === "initialize") {
      response.result = { protocolVersion: 1, agentCapabilities: {
        sessionCapabilities: { list: {}, resume: {} },
      } };
    } else {
      appendFileSync("requests.log", JSON.stringify({ method, params }) + "\n");
      if (method === "session/list" && ++pages <= 2) {
        response.result = {
          sessions: pages === 2 && scenario === "invalid" ? { sessionId: "remembered" } :
            pages === 2 && scenario === "found" ? [{ sessionId: "remembered" }] : [],
          nextCursor: pages === 2 && scenario === "missing" ? null :
            scenario === "object" && pages === 2 ? { cursor: "next" } : "next",
        };
      } else if (method === "session/resume") {
        write({ jsonrpc: "2.0", method: "session/update", params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "restored" } },
        } });
        response.result = { sessionId: params.sessionId };
      } else {
        response.error = { code: -32001, message: "unexpected fixture request" };
      }
    }
    write(response);
  };
}

export const acpPeer = defineRpcPeer(import.meta, { configuration, prompt, sessions });
