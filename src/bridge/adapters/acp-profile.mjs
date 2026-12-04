import { usesGoogleAcp } from "../agents.mjs";
import { readAppManifest } from "../version.mjs";
import { readRpcPages } from "./rpc-pages.mjs";

export function acpArgs(kind) {
  if (usesGoogleAcp(kind)) return ["acp"];
  if (kind === "dsh") return ["--profile", "acp"];
  if (kind === "cursor") return ["acp", "--force", "--trust"];
  return ["--auto", "acp"];
}

export async function initializeAcp(rpc, kind, clientName, timeout) {
  const initialization = await rpc.request(
    "initialize",
    {
      protocolVersion: 1,
      clientInfo: { name: clientName, version: readAppManifest().version },
      clientCapabilities: {},
    },
    timeout,
  );
  if (
    usesGoogleAcp(kind) &&
    (initialization.protocolVersion !== 1 ||
      !(
        initialization.agentCapabilities?.loadSession ||
        initialization.agentCapabilities?.sessionCapabilities?.resume
      ))
  )
    throw new Error(`CLI_ACP_RESUME_UNSUPPORTED: ${kind}`);
  return initialization;
}

export async function hasAcpSession(rpc, cwd, sessionId) {
  const pages = readRpcPages(rpc, "session/list", { cwd }, {
    repeatedCursorError: "ACP_SESSION_CURSOR_REPEATED",
  });
  for await (const page of pages)
    if (page.sessions?.some((session) => session.sessionId === sessionId))
      return true;
  return false;
}

function flattenOptions(options = []) {
  return options.flatMap((o) => (o.options ? flattenOptions(o.options) : [o]));
}
function acpOptions(configOptions) {
  return {
    model: configOptions.find(
      (o) => o.id === "model" || o.category === "model",
    ),
    reasoning_effort: configOptions.find(
      (o) =>
        ["reasoning_effort", "thinking", "thinking_level"].includes(o.id) ||
        o.category === "thought_level",
    ),
  };
}
export function createAcpConfiguration(rpc, kind) {
  let sessionId;
  let options = [];
  let models;
  let pendingOptions;

  function profile() {
    const current = acpOptions(options);
    return { ...current, legacy: current.model ? undefined : models };
  }

  function verify(execution) {
    const current = profile();
    const applied = {
      model: current.model ? current.model.currentValue : current.legacy?.currentModelId,
      reasoning_effort: current.reasoning_effort?.currentValue,
    };
    for (const [key, value] of Object.entries(execution)) {
      if (value && applied[key] !== value) throw new Error(`EXECUTION_MISMATCH: ${key}`);
    }
    return applied;
  }

  function setOption(option, value, timeout, key) {
    return rpc.request(
      "session/set_config_option",
      { sessionId, configId: option.id, value },
      timeout,
      {
        onResponse({ error, result }) {
          if (error) return;
          if (Array.isArray(result?.configOptions)) options = result.configOptions;
          else if (key) throw new Error(`EXECUTION_UNCONFIRMED: ${key}`);
          if (key && acpOptions(options)[key]?.currentValue !== value)
            throw new Error(`EXECUTION_MISMATCH: ${key}`);
        },
      },
    );
  }

  async function selectLegacyModel(legacy, model) {
    if (!legacy.availableModels?.some((item) => item.modelId === model))
      throw new Error(`UNSUPPORTED_MODEL: ${model}`);
    if (model !== legacy.currentModelId) {
      await rpc.request("session/set_model", { sessionId, modelId: model }, 15000, {
        onResponse({ error }) { if (!error) legacy.currentModelId = model; },
      });
    }
  }

  return {
    open(method, params, timeout, onSession) {
      sessionId = params.sessionId;
      return rpc.request(method, params, timeout, {
        onResponse({ error, result }) {
          if (error) return;
          const id = result?.sessionId || params.sessionId;
          if (typeof id !== "string" || !id) throw new Error("SESSION_ID_UNVERIFIABLE");
          if (params.sessionId && id !== params.sessionId) return;
          sessionId = id;
          if (Array.isArray(result?.configOptions)) options = result.configOptions;
          else if (pendingOptions?.id === id) options = pendingOptions.options;
          pendingOptions = undefined;
          models = usesGoogleAcp(kind) && result?.models
            ? { ...result.models }
            : undefined;
          onSession?.(id);
        },
      });
    },
    observe(message) {
      const { method, params } = message;
      const update = params?.update;
      const id = params?.sessionId;
      if (method !== "session/update" || typeof id !== "string" || !id ||
          update?.sessionUpdate !== "config_option_update" || !Array.isArray(update.configOptions))
        return false;
      if (!sessionId) {
        pendingOptions = { id, options: update.configOptions };
        return false;
      }
      if (id !== sessionId) return false;
      options = update.configOptions;
      return true;
    },
    get options() { return options; },
    get verification() { return profile().legacy ? "ACP session model" : "ACP configOptions"; },
    confirmSession(option) {
      return setOption(option, option.currentValue, 10000);
    },
    async apply(execution) {
      const initial = profile();
      if (initial.legacy && execution.reasoning_effort && !initial.reasoning_effort)
        throw new Error(`UNSUPPORTED_EXECUTION_OPTION: reasoning_effort=${execution.reasoning_effort}`);
      const confirmed = {};
      let applied = verify(confirmed);
      for (const key of ["model", "reasoning_effort"]) {
        const value = execution[key];
        if (!value) continue;
        const current = profile();
        if (key === "model" && current.legacy) await selectLegacyModel(current.legacy, value);
        else {
          const option = current[key];
          if (!option || !flattenOptions(option.options).some((item) => item.value === value))
            throw new Error(`UNSUPPORTED_EXECUTION_OPTION: ${key}=${value}`);
          await setOption(option, value, 15000, key);
        }
        confirmed[key] = value;
        applied = verify(confirmed);
      }
      return applied;
    },
    verify,
    catalog() {
      const current = profile();
      const applied = verify({});
      return {
        models: current.legacy
          ? (current.legacy.availableModels || []).map((item) => ({ id: item.modelId, label: item.name }))
          : flattenOptions(current.model?.options).map((item) => ({ id: item.value, label: item.name })),
        current_model: applied.model,
        efforts: flattenOptions(current.reasoning_effort?.options).map((item) => ({ id: item.value, label: item.name })),
        current_effort: applied.reasoning_effort,
        source: current.legacy ? "ACP session models" : "ACP configOptions",
      };
    },
  };
}
