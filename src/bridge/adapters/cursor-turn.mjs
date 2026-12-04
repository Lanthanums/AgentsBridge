import { launch } from "../process.mjs";

function assistantText(event) {
  return event.message?.content?.filter?.((part) => part.type === "text")
    .map((part) => part.text).join("") || (typeof event.text === "string" ? event.text : "");
}

function toolUpdate(event) {
  const shell = event.tool_call?.shellToolCall;
  const result = shell?.result?.success || shell?.result?.error;
  return {
    ...event,
    toolCallId: event.call_id || event.tool_call_id,
    status: event.subtype === "completed" ? "completed" : "in_progress",
    command: shell?.args?.command,
    exit_code: result?.exitCode ?? null,
    output: result?.interleavedOutput ?? result?.stdout ?? shell?.result,
  };
}

function resultUsage(event) {
  const usage = event.usage || {};
  const tokens = usage.totalTokens ?? (
    usage.inputTokens != null && usage.outputTokens != null
      ? usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0)
      : null
  );
  return {
    ...usage,
    tokens,
    tokens_basis: usage.totalTokens != null ? "native total" : "reported input + output + cache-read + cache-write",
    cost_usd: event.total_cost_usd ?? null,
    duration_ms: event.duration_ms,
    source: "Cursor result",
  };
}

export function launchCursorTurn(spec, args, { cwd, env, priorSession, signal, emit }) {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers();
  let sessionId, finalResult, settled = false, stderr = "";
  const finish = (complete, value) => {
    if (settled) return;
    settled = true;
    signal.removeEventListener("abort", cancel);
    complete(value);
  };
  const fail = (error) => finish(reject, error);
  const cancel = () => fail(signal.reason);

  const onLine = (line) => {
    if (settled || finalResult) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) return;
    try {
      const id = event.session_id;
      const providerFailure = event.type === "result" && event.is_error;
      if (id != null && (typeof id !== "string" || (!id && !providerFailure)))
        throw new Error("SESSION_ID_UNVERIFIABLE");
      const expected = sessionId ?? priorSession;
      if (id && expected && id !== expected)
        throw new Error(`RESUME_ID_MISMATCH expected=${expected} returned=${id}`);
      if (event.type === "result") {
        if (providerFailure) {
          fail(new Error(`CURSOR_RESULT_ERROR: ${event.result}`));
          if (sessionId) emit("native", event);
          return;
        }
        if (!sessionId) throw new Error("SESSION_ID_UNVERIFIABLE");
        if (typeof event.result !== "string") throw new Error("CURSOR_RESULT_TEXT_INVALID");
        finalResult = { text: event.result, usage: resultUsage(event), session_id: sessionId };
        emit("native", event);
        if (!settled) emit("text", { text: finalResult.text, incremental: false });
        if (!settled) emit("usage", finalResult.usage);
        return;
      }
      const isBinding = !sessionId && event.type === "system" && id;
      if (isBinding || sessionId) emit("native", event);
      if (settled) return;
      if (isBinding) {
        sessionId = id;
        emit("session", { session_id: id, resumed: Boolean(priorSession), verified: true });
      } else if (sessionId && event.type === "assistant") {
        emit("text", { text: assistantText(event), incremental: event.timestamp_ms != null });
      } else if (sessionId && event.type === "tool_call") {
        emit("tool", toolUpdate(event));
      }
    } catch (error) {
      fail(error);
    }
  };

  const child = launch(spec, args, {
    cwd,
    env,
    onLine,
    onErrorLine: (line) => {
      if (settled) return;
      stderr = (stderr + "\n" + line).slice(-16000);
      try {
        emit("diagnostic", { text: line });
      } catch (error) {
        fail(error);
      }
    },
  });
  signal.addEventListener("abort", cancel, { once: true });
  child.on("error", fail);
  child.on("protocolError", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.stderr.on("error", fail);
  child.once("close", (code) => {
    if (code !== 0) fail(new Error(`CLI_EXIT_${code}: ${stderr.slice(-1500)}`));
    else if (!sessionId) fail(new Error("SESSION_ID_UNVERIFIABLE"));
    else if (!finalResult) fail(new Error("CURSOR_RESULT_MISSING"));
    else finish(resolve, finalResult);
  });
  try {
    child.stdin.end();
  } catch (error) {
    fail(error);
  }
  return {
    child,
    result: promise,
    get active() {
      return !settled && !finalResult;
    },
  };
}
