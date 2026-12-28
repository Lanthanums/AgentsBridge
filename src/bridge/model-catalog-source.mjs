import { cliWorkingDirectory, discover, pinLaunchSpec, unavailableCliError } from "./discover.mjs";
import { readUntilAborted } from "./abortable-read.mjs";
import { Rpc, launch, killTree } from "./process.mjs";
import { acpArgs, initializeAcp } from "./adapters/acp-profile.mjs";
import { createAcpConfiguration } from "./adapters/acp-configuration.mjs";
import { codexServerArgs, initializeCodex } from "./adapters/codex-profile.mjs";
import { readCodexModels } from "./adapters/codex-models.mjs";
import { parseCursorModels } from "./cursor-models.mjs";
import { isWorkerKind } from "./agents.mjs";
import { changedCliError, cliInstallationRevision } from "./probed.mjs";

/**
 * @typedef {import("./agents.mjs").WorkerKind} WorkerKind
 * @typedef {import("./discover.mjs").LaunchSpec} LaunchSpec
 * @typedef {import("../model-catalog").CatalogResult} CatalogResult
 * @typedef {import("../model-catalog").CatalogQuery & {cursorConfig?: string | null,
 *   specs?: Partial<Record<WorkerKind, import("./discover.mjs").CliSpec>>}} CatalogSelection
 * @typedef {{signal: AbortSignal, recordCleanupFailure(error: unknown, dispose: () => Promise<void>): void}} Probe
 * @typedef {{model?: string, cursorConfig?: string, read(probe: Probe): Promise<CatalogResult>}} CatalogRequest
 */

// A caller may follow live discovery or use its own pinned launch specification.
// Only identical requests against the same installation share a probe.
// An omitted Cursor profile inherits the parent. Null pins its absence, even
// if a process-level override is added while this request is queued.
/** @param {CatalogSelection} input */
export function createCatalogSource({ to, cwd, model, specs, cursorConfig = process.env.CURSOR_CONFIG_DIR }) {
  if (!isWorkerKind(to)) throw new Error("UNKNOWN_AGENT");
  const workspace = cliWorkingDirectory(cwd);
  const pinned = specs != null;
  const pinnedSpec = pinLaunchSpec(specs?.[to]);
  const select = () => {
    const spec = pinned ? pinnedSpec : pinLaunchSpec(discover({ cwd: workspace })[to]);
    if (!spec) return;
    const request = catalogRequest(to, spec, workspace, model, cursorConfig ?? undefined);
    const key = JSON.stringify([to, spec.command, spec.args, workspace, request.model, request.cursorConfig]);
    return { spec, request, key };
  };

  return {
    resolve() {
      const selected = select();
      if (!selected) throw unavailableCliError(to);
      const { spec, request, key } = selected;
      const readRevision = () => cliInstallationRevision(spec, workspace);
      const revision = readRevision();
      return {
        key,
        revision,
        read: request.read,
        assertCurrent() {
          if (revision !== null && revision !== readRevision()) throw changedCliError(to);
        },
      };
    },
    /** @param {string} key */
    confirm(key) {
      if (!pinned && select()?.key !== key) throw changedCliError(to);
    },
  };
}

/**
 * @param {WorkerKind} to @param {LaunchSpec} spec @param {string} cwd @param {string} [model]
 * @param {string} [cursorConfig]
 * @returns {CatalogRequest}
 */
function catalogRequest(to, spec, cwd, model, cursorConfig) {
  if (to === "cursor") return {
    cursorConfig,
    read: (probe) => cursorCatalog(spec, cwd, probe, cursorConfig),
  };
  const codex = to === "codex";
  const selectedModel = codex ? undefined : model || undefined;
  return {
    model: selectedModel,
    read(probe) {
      const rpc = new Rpc(spec, codex ? codexServerArgs : acpArgs(to), { cwd });
      return runProbe(
        probe,
        (signal) => codex
          ? codexCatalog(rpc, signal)
          : acpCatalog(rpc, to, cwd, selectedModel, signal),
        () => rpc.destroy(),
      );
    },
  };
}

/**
 * @template T
 * @param {Probe} probe
 * @param {(signal: AbortSignal) => Promise<T>} read
 * @param {() => Promise<void>} dispose
 * @param {Parameters<typeof readUntilAborted>[2]} [timeLimit]
 */
async function runProbe({ signal, recordCleanupFailure }, read, dispose, timeLimit) {
  try {
    return await readUntilAborted(signal, read, timeLimit);
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    try {
      await dispose();
    } catch (error) {
      recordCleanupFailure(error, dispose);
      throw error;
    }
  }
}

/**
 * @param {LaunchSpec} spec @param {string} cwd @param {Probe} probe
 * @param {string} [cursorConfig] @returns {Promise<CatalogResult>}
 */
async function cursorCatalog(spec, cwd, probe, cursorConfig) {
  const limit = 1024 * 1024;
  /** @type {ReturnType<typeof launch> | undefined} */
  let child;
  /** @type {string} */
  const stdout = await runProbe(
    probe,
    () => new Promise((resolve, reject) => {
      /** @type {string[]} */
      const lines = [];
      let bytes = 0,
        diagnostic = "";
      child = launch(spec, ["--list-models"], {
        cwd,
        env: { CURSOR_CONFIG_DIR: cursorConfig },
        onLine: (line) => {
          if (!line || bytes > limit) return;
          bytes += Buffer.byteLength(line);
          if (bytes > limit) reject(new Error("MODEL_CATALOG_TOO_LARGE"));
          else lines.push(line);
        },
        onErrorLine: (line) => {
          diagnostic = (diagnostic + line).slice(-1000);
        },
      });
      child.on("error", reject);
      child.on("protocolError", reject);
      child.on("close", (code) =>
        code === 0
          ? resolve(lines.join("\n"))
          : reject(new Error(`MODEL_CATALOG_EXIT_${code}: ${diagnostic}`)),
      );
      child.stdin.end();
    }),
    () => killTree(child),
    { ms: 20000, error: new Error("MODEL_CATALOG_TIMEOUT") },
  );
  return {
    agent: "cursor",
    models: parseCursorModels(stdout),
    source: "CLI --list-models",
  };
}

/** @param {Rpc} rpc @param {AbortSignal} signal @returns {Promise<CatalogResult>} */
async function codexCatalog(rpc, signal) {
  await initializeCodex(rpc, { name: "agentsbridge-options", timeout: 20000, signal });
  return {
    agent: "codex",
    models: await readCodexModels(rpc, signal),
    source: "Codex model/list",
  };
}

/**
 * @param {Rpc} rpc @param {WorkerKind} to @param {string} cwd
 * @param {string | undefined} model @param {AbortSignal} signal
 * @returns {Promise<CatalogResult>}
 */
async function acpCatalog(rpc, to, cwd, model, signal) {
  await initializeAcp(rpc, { kind: to, name: "agentsbridge-options", timeout: 20000 });
  signal.throwIfAborted();
  const configuration = createAcpConfiguration(rpc, to);
  rpc.on("notification", configuration.observe);
  try {
    await configuration.open("session/new", { cwd, mcpServers: [] }, 20000);
    signal.throwIfAborted();
    if (model) await configuration.apply({ model });
    return { agent: to, ...configuration.catalog() };
  } finally {
    rpc.off("notification", configuration.observe);
  }
}
