import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { requireNativeSessionId } from "../agents.mjs";
import { applicationVersion } from "../version.mjs";

export const codexServerArgs = Object.freeze(["app-server", "--stdio"]);

export function isolatedCodexArgs() {
  const file = join(homedir(), ".codex/config.toml");
  const names = existsSync(file)
    ? [
        ...readFileSync(file, "utf8").matchAll(
          /^\[mcp_servers\.([^\.\]]+)\]/gm,
        ),
      ].map((m) => m[1])
    : [];
  return names.flatMap((n) => ["-c", `mcp_servers.${n}.enabled=false`]);
}

/**
 * @typedef {import("../process.mjs").Rpc} Rpc
 * @param {Pick<Rpc, "request" | "notify">} rpc
 * @param {{name: string, version?: string, timeout: number, signal?: AbortSignal,
 *   onResponse?(response: unknown): void}} options
 */
export async function initializeCodex(rpc, {
  name, version = applicationVersion(), timeout, signal, onResponse,
}) {
  const response = await rpc.request(
    "initialize",
    { clientInfo: { name, version }, capabilities: { experimentalApi: true } },
    timeout,
  );
  // Protocol diagnostics retain a successful reply even if the notification fails.
  onResponse?.(response);
  signal?.throwIfAborted();
  await rpc.notify("initialized");
}

/**
 * Managed workers provide an explicit list, including an empty one. Probes
 * omit config and retain the transport's default timeout.
 * @param {Pick<Rpc, "request" | "terminalError">} rpc
 * @param {Pick<import("../agents.mjs").WorkerStart, "cwd" | "sessionId" | "mcpServers"> & {timeout?: number}} options
 */
export async function openCodexThread(rpc, { cwd, sessionId, mcpServers, timeout }) {
  const config = mcpServers && Object.fromEntries(
    mcpServers.map(({ name, command, args, env }) => [
      `mcp_servers.${name}`,
      { command, args, env: Object.fromEntries(env.map((x) => [x.name, x.value])), enabled: true },
    ]),
  );
  const response = await rpc.request(
    sessionId ? "thread/resume" : "thread/start",
    {
      ...(sessionId ? { threadId: sessionId } : {}),
      cwd,
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      ...(config && { config }),
    },
    timeout,
  );
  if (rpc.terminalError) throw rpc.terminalError;
  const opened = /** @type {{thread?: {id?: unknown, model?: unknown}, model?: unknown} | null} */ (response);
  const id = requireNativeSessionId(opened?.thread?.id);
  const model = opened?.model || opened?.thread?.model;
  if (model != null && typeof model !== "string") throw new Error("CODEX_MODEL_INVALID: thread");
  return { id, model };
}
