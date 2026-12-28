import { asError, errorMessage, errorStack, observeSafely } from "./system-errors.mjs";
import { listenLoopback, loopback, maxTcpPort } from "./loopback.mjs";
import { setImmediate } from "node:timers/promises";
import http from "node:http";
import net from "node:net";
import { mkdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { isDirectRun } from "./entrypoint.mjs";
import { createEventSubscriptions } from "./event-subscriptions.mjs";
import { dataHome, bridgePipe, endpointFileFor } from "./paths.mjs";
import { Journal } from "./journal.mjs";
import { Engine } from "./engine.mjs";
import { uiLauncher } from "./ui-launcher.mjs";
import { loadConfig } from "./config.mjs";
import { bridgeBuild } from "./version.mjs";
import { createBridgeAccess } from "./bridge-access.mjs";
import { createBridgeRpc } from "./bridge-rpc.mjs";
import { handleRpcHttp } from "./rpc-http.mjs";
import { createAdapter } from "./adapters/index.mjs";
import { createModelCatalog } from "./execution-options.mjs";

/** @param {string} home @param {unknown} reason */
function recordBridgeFailure(home, reason) {
  const error = asError(reason, "BRIDGE_FAILURE");
  try {
    appendFileSync(
      join(home, "bridge.log"),
      `${new Date().toISOString()} ${errorStack(error) || error.message}\n`,
    );
  } catch (failure) {
    observeSafely(() => console.error("Bridge audit write failed", errorMessage(failure)));
  }
}

/**
 * @param {{
 *   home?: string, port?: number,
 *   engineOptions?: Omit<import("./engine.mjs").EngineOptions, "issueWorkerEndpoint">
 * }} [options]
 */
export async function startDaemon({
  home = dataHome,
  engineOptions = {},
  port = 0,
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > maxTcpPort)
    throw new Error("INVALID_BRIDGE_PORT");
  mkdirSync(home, { recursive: true });
  const config = loadConfig(home);
  /** @param {unknown} error */
  const audit = (error) => recordBridgeFailure(home, error);
  // Startup rollback can see only services whose construction has finished.
  /** @type {{modelCatalog?: ReturnType<typeof createModelCatalog>,
   *   subscriptions?: ReturnType<typeof createEventSubscriptions>, engine?: Engine, server?: http.Server}} */
  const acquired = {};
  /** @type {Promise<void> | undefined} */
  let closing;
  const shutdownController = new AbortController();
  const shutdownSignal = shutdownController.signal;
  /** @type {PromiseWithResolvers<void>} */
  const released = Promise.withResolvers();
  const journal = new Journal(home, { onObserverError: audit });

  /** @param {boolean} preserve */
  async function release(preserve) {
    shutdownController.abort(new Error("BRIDGE_RELOADING"));
    let failure;
    const { engine, server, modelCatalog, subscriptions } = acquired;
    for (const dispose of [
      () => engine?.destroy({ preserve }),
      () => modelCatalog?.close(shutdownSignal.reason),
      () => subscriptions?.close(),
      () => server?.listening && new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve(undefined));
      }),
      () => journal.close(),
    ]) {
      try {
        await dispose();
      } catch (reason) {
        const error = asError(reason, "BRIDGE_CLEANUP_FAILED");
        if (failure) audit(error);
        else failure = error;
      }
    }
    if (failure) throw failure;
  }

  try {
    const modelCatalog = createModelCatalog();
    acquired.modelCatalog = modelCatalog;
    const subscriptions = createEventSubscriptions(journal, { onBackgroundError: audit });
    acquired.subscriptions = subscriptions;
    const ui = uiLauncher(journal, { lifetime: shutdownSignal });
    // Issued only when a worker starts, after the listener has an address.
    /** @type {(...args: Parameters<ReturnType<typeof createBridgeAccess>["issue"]>) => import("./paths.mjs").BridgeEndpoint} */
    const issueWorkerEndpoint = (collaboration, task, host) => ({
      url: address,
      token: access.issue(collaboration, task, host),
    });
    const engine = new Engine(journal, {
      ...config,
      factory: (kind, { cwd }) => createAdapter(kind, { cwd, modelCatalog }),
      onBackgroundError: audit,
      ...engineOptions,
      issueWorkerEndpoint,
      ui: engineOptions.ui || ui,
    });
    acquired.engine = engine;
    const access = createBridgeAccess(engine);

    let preparing = false;
    /** @param {boolean} preserve @returns {Promise<void>} */
    const beginShutdown = (preserve) => {
      if (closing) return closing;
      // Preparation can synchronously abort an active read. Its listeners
      // must join the accepted close or try again if preparation declined.
      if (preparing) return Promise.resolve().then(() => beginShutdown(preserve));
      preparing = true;
      try {
        engine.prepareShutdown(preserve);
        // Let the shutdown RPC send its receipt before releasing the listener.
        closing = setImmediate().then(() => release(preserve)).finally(released.resolve);
        return closing;
      } finally {
        preparing = false;
      }
    };

    async function close({ preserve = false } = {}) {
      return beginShutdown(preserve);
    }

    const { version, buildId } = bridgeBuild();
    const rpc = createBridgeRpc({
      engine,
      journal,
      ui,
      access,
      address: () => address,
      buildId,
      version,
      shutdownSignal,
      modelCatalog,
      shutdown(p) {
        // A cached client must explicitly choose preservation or cancellation.
        if (p.preserve !== true && p.cancel !== true)
          throw new Error(
            "SHUTDOWN_MODE_REQUIRED: preserve=true for idle reload; cancel=true for explicit shutdown",
          );
        if (!closing) {
          const preserve = p.preserve === true;
          void beginShutdown(preserve).catch(audit);
          journal.append("bridge.reloading", null, { preserve, build_id: buildId });
        }
        return { ok: true };
      },
    });
    const server = http.createServer(async (req, res) => {
      /** @param {unknown} error */
      const fail = (error) => {
        audit(error);
        if (!res.destroyed) observeSafely(() => res.destroy(), audit);
      };
      res.on("error", fail);
      try {
        const principal = access.authenticate(req.headers);
        if (!principal) {
          res.writeHead(403).end();
          return;
        }
        const url = req.url && URL.parse(req.url, `http://${loopback}`);
        if (!url) {
          res.writeHead(400).end();
          return;
        }
        const { owner, scope, scopeSignal } = principal;
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (req.method === "GET" && url.pathname === "/events" && owner) {
          subscriptions.subscribe(res, {
            after: url.searchParams.get("after"),
            collaborationId: url.searchParams.get("collab_id"),
          });
          return;
        }
        if (req.method === "POST" && url.pathname === "/rpc") {
          await handleRpcHttp(req, res, { rpc, scope, scopeSignal, audit, shutdownSignal });
          return;
        }
        res.writeHead(404).end();
      } catch (error) {
        // A rejected request listener is not observed by the HTTP server.
        fail(error);
      }
    });
    acquired.server = server;
    const address = await listenLoopback(server, port);
    server.on("error", audit);
    const descriptor = {
      url: address,
      token: access.token,
      pid: process.pid,
      home,
      started_at: new Date().toISOString(),
    };
    // Set the requested mode before the first credential byte is written.
    journal.writeJson(endpointFileFor(home), descriptor, { mode: 0o600 });
    engine.on("event", access.observe);
    engine.on("collaborationTerminal", access.revoke);
    return { server, journal, engine, descriptor, issueWorkerEndpoint, close, released: released.promise };
  } catch (error) {
    try {
      await release(true);
    } catch (cleanupError) {
      audit(cleanupError);
    }
    throw error;
  }
}
if (isDirectRun(import.meta)) {
  // OS-owned named pipe is the single-instance lock; stale endpoint files are harmless.
  mkdirSync(dataHome, { recursive: true });
  const lock = net.createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.end("agentsbridge\n");
  });
  lock.on("error", () => process.exit(0));
  lock.listen(bridgePipe, async () => {
    try {
      const daemon = await startDaemon();
      const stop = () => void daemon.close().then(
        () => process.exit(0),
        (error) => {
          recordBridgeFailure(dataHome, error);
          process.exit(1);
        },
      );
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      void daemon.released.then(() => lock.close());
    } catch (error) {
      recordBridgeFailure(dataHome, error);
      process.exit(1);
    }
  });
}
