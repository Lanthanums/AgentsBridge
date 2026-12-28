import { executionFields, isNativeSessionId, requireNativeSessionId, usesGoogleAcp } from "../agents.mjs";

/**
 * @typedef {import("../agents.mjs").ExecutionSelection} Execution
 * @typedef {Pick<import("../agents.mjs").WorkerStart, "cwd" | "mcpServers">} Start
 * @typedef {{id?: unknown, currentValue?: unknown, category?: unknown, options?: unknown}} Option
 * @typedef {{currentModelId?: unknown, availableModels?: unknown}} LegacyModels
 * @typedef {{sessionId: string, idReported: boolean, modes: unknown}} Opening
 */

/** @param {unknown} source @returns {Option[] | undefined} */
function configOptions(source) {
  const items = /** @type {{configOptions?: unknown} | null} */ (source)?.configOptions;
  return Array.isArray(items) ? items : undefined;
}

/** @param {unknown} value */
function selected(value) {
  return typeof value === "string" ? value : undefined;
}

/** @param {Option} option */
function configId(option) {
  if (typeof option.id !== "string" || !option.id.trim()) throw new Error("ACP_CONFIG_INVALID: id");
  return option.id;
}

/** @param {Option | undefined} option @param {LegacyModels} [legacy] */
function choices(option, legacy) {
  if (option) configId(option);
  const items = legacy ? legacy.availableModels : option?.options;
  const key = legacy ? "modelId" : "value";
  if (items == null) return [];
  if (!Array.isArray(items)) throw new Error("ACP_CHOICE_INVALID");
  const result = [];
  // Groups are display-only. Traverse in provider order without a call per level.
  /** @type {Array<{options?: unknown, modelId?: unknown, value?: unknown, name?: unknown} | null>} */
  const stack = items.slice().reverse();
  while (stack.length) {
    const item = stack.pop();
    if (key === "value" && Array.isArray(item?.options)) {
      for (let i = item.options.length - 1; i >= 0; i--) stack.push(item.options[i]);
      continue;
    }
    const id = item?.[key];
    if (typeof id !== "string" || !id.trim()) throw new Error("ACP_CHOICE_INVALID");
    result.push({ id, label: typeof item?.name === "string" ? item.name : id });
  }
  return result;
}

/**
 * @param {Pick<import("../process.mjs").Rpc, "request">} rpc
 * @param {import("../agents.mjs").WorkerKind} kind
 */
export function createAcpConfiguration(rpc, kind) {
  const google = usesGoogleAcp(kind);
  /** @type {string | undefined} */
  let sessionId;
  /** @type {Option[]} */
  let options = [];
  /** @type {LegacyModels | undefined} */
  let models;
  /** @type {{id: string, options: Option[]} | undefined} */
  let pendingOptions;

  function profile() {
    const model = options.find((o) => o?.id === "model" || o?.category === "model");
    const reasoning_effort = options.find((o) =>
      typeof o?.currentValue !== "boolean" && (
        o?.id === "reasoning_effort" || o?.id === "thinking" || o?.id === "thinking_level" ||
        o?.category === "thought_level"
      ),
    );
    return { model, reasoning_effort, legacy: model ? undefined : models };
  }

  /** @param {Execution} execution */
  function verify(execution) {
    const current = profile();
    const applied = {
      model: selected(current.model ? current.model.currentValue : current.legacy?.currentModelId),
      reasoning_effort: selected(current.reasoning_effort?.currentValue),
    };
    for (const key of executionFields) {
      if (execution[key] && applied[key] !== execution[key])
        throw new Error(`EXECUTION_MISMATCH: ${key}`);
    }
    return applied;
  }

  /** @param {Option} option @param {string | boolean} value @param {number} timeout @param {keyof Execution} [key] */
  function setOption(option, value, timeout, key) {
    return rpc.request(
      "session/set_config_option",
      { sessionId, configId: configId(option), value },
      timeout,
      {
        onResponse({ error, result }) {
          if (error) return;
          const next = configOptions(result);
          if (next) options = next;
          else if (key) throw new Error(`EXECUTION_UNCONFIRMED: ${key}`);
          if (key && profile()[key]?.currentValue !== value)
            throw new Error(`EXECUTION_MISMATCH: ${key}`);
        },
      },
    );
  }

  /** @param {LegacyModels} legacy @param {string} model */
  async function selectLegacyModel(legacy, model) {
    if (!choices(undefined, legacy).some((item) => item.id === model))
      throw new Error(`UNSUPPORTED_MODEL: ${model}`);
    if (model !== legacy.currentModelId) {
      await rpc.request("session/set_model", { sessionId, modelId: model }, 15000, {
        onResponse({ error }) { if (!error) legacy.currentModelId = model; },
      });
    }
  }

  return {
    // Bound during response dispatch, before any following update in the same chunk.
    get sessionId() { return sessionId; },
    /**
     * @param {["session/new", Start & {sessionId?: never}, number] |
     *   ["session/resume" | "session/load", Start & {sessionId: string}, number]} args
     */
    async open(...[method, params, timeout]) {
      sessionId = params.sessionId;
      /** @type {Opening | undefined} */
      let opened;
      await rpc.request(method, params, timeout, {
        onResponse({ error, result }) {
          if (error) return;
          const response = /** @type {{sessionId?: unknown, modes?: unknown, models?: LegacyModels} | null} */ (result);
          // An omitted resume id pins updates to the requested id without proving restoration.
          const id = requireNativeSessionId(response?.sessionId ?? params.sessionId);
          opened = { sessionId: id, idReported: response?.sessionId === id, modes: response?.modes };
          if (params.sessionId && id !== params.sessionId) return;
          sessionId = id;
          const next = configOptions(result);
          if (next) options = next;
          else if (pendingOptions?.id === id) options = pendingOptions.options;
          pendingOptions = undefined;
          models = google && response?.models ? { ...response.models } : undefined;
        },
      });
      if (!opened) throw new Error("SESSION_ID_UNVERIFIABLE");
      return opened;
    },
    /** @param {import("../process.mjs").RpcNotification} message */
    observe(message) {
      const params = /** @type {{sessionId?: unknown, update?: {sessionUpdate?: unknown}} | null} */ (message.params);
      const id = params?.sessionId;
      if (message.method !== "session/update" || !isNativeSessionId(id) ||
          params?.update?.sessionUpdate !== "config_option_update")
        return false;
      const next = configOptions(params.update);
      if (!next) return false;
      if (!sessionId) {
        pendingOptions = { id, options: next };
        return false;
      }
      if (id !== sessionId) return false;
      options = next;
      return true;
    },
    get verification() { return profile().legacy ? "ACP session model" : "ACP configOptions"; },
    confirmSession() {
      // Reapply a current value to elicit a session-tagged update without a model turn.
      const option = options.find((item) =>
        item?.id === "reasoning_effort" || item?.id === "thinking" || item?.id === "mode" ||
        (google && item?.category === "mode"),
      );
      const value = option?.currentValue;
      if (option && (typeof value === "string" || typeof value === "boolean"))
        return setOption(option, value, 10000);
      return undefined;
    },
    /** @param {Execution} execution */
    async apply(execution) {
      const initial = profile();
      if (initial.legacy && execution.reasoning_effort && !initial.reasoning_effort)
        throw new Error(`UNSUPPORTED_EXECUTION_OPTION: reasoning_effort=${execution.reasoning_effort}`);
      /** @type {Execution} */
      const confirmed = {};
      let applied = verify(confirmed);
      for (const key of executionFields) {
        const value = execution[key];
        if (!value) continue;
        const current = profile();
        if (key === "model" && current.legacy) await selectLegacyModel(current.legacy, value);
        else {
          const option = current[key];
          if (!option || !choices(option).some((item) => item.id === value))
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
        models: choices(current.model, current.legacy),
        current_model: applied.model,
        efforts: choices(current.reasoning_effort),
        current_effort: applied.reasoning_effort,
        source: current.legacy ? "ACP session models" : "ACP configOptions",
      };
    },
  };
}
