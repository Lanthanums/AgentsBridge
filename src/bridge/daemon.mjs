import { randomInt } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { mkdirSync, appendFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { createEventSubscriptions } from "./event-subscriptions.mjs";
import { dataHome, bridgePipe } from "./paths.mjs";
import { Journal } from "./journal.mjs";
import { Engine } from "./engine.mjs";
import { uiLauncher } from "./ui-launcher.mjs";
import { projectRoot } from "./discover.mjs";
import { loadConfig } from "./config.mjs";
import { readAppManifest, sourceVersion } from "./version.mjs";
import { createBridgeAccess } from "./bridge-access.mjs";
import { createBridgeRpc } from "./bridge-rpc.mjs";
import { handleRpcHttp } from "./rpc-http.mjs";
import { createAdapter } from "./adapters/index.mjs";
import { createModelCatalog } from "./execution-options.mjs";

function recordBridgeFailure(home, error) {
  try {
    appendFileSync(
      join(home, "bridge.log"),
      `${new Date().toISOString()} ${error.stack || error}\n`,
    );
  } catch (failure) {
    console.error("Bridge audit write failed", failure.message);
  }
}

const firstDynamicPort = 49152;
const afterLastDynamicPort = 65536;
const automaticPortAttempts = 16;

async function listenLoopback(server, port) {
  const automatic = port === 0;
  for (let attempt = 1; ; attempt++) {
    const candidate = automatic ? randomInt(firstDynamicPort, afterLastDynamicPort) : port;
    try {
      server.listen(candidate, "127.0.0.1");
      await once(server, "listening");
      return;
    } catch (error) {
      if (
        !automatic ||
        attempt === automaticPortAttempts ||
        !["EADDRINUSE", "EACCES"].includes(error.code)
      )
        throw error;
    }
  }
}

export async function startDaemon({
  home = dataHome,
  engineOptions = {},
  port = 0,
} = {}) {
  mkdirSync(home, { recursive: true });
  const config = loadConfig(home);
  const audit = (error) => recordBridgeFailure(home, error);
  const journal = new Journal(home, { onObserverError: audit });
  const modelCatalog = createModelCatalog();
  let engine, subscriptions, server;
  let closing;
  const shutdownController = new AbortController();
  const shutdownSignal = shutdownController.signal;
  const released = Promise.withResolvers();

  async function release(preserve) {
    shutdownController.abort(new Error("BRIDGE_RELOADING"));
    let failure;
    for (const dispose of [
      () => engine?.destroy({ preserve }),
      () => modelCatalog.close(shutdownSignal.reason),
      () => subscriptions?.close(),
      () => server?.listening && new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      }),
      () => journal.close(),
    ]) {
      try {
        await dispose();
      } catch (error) {
        if (failure) audit(error);
        else failure = error;
      }
    }
    if (failure) throw failure;
  }

  function beginShutdown(preserve) {
    if (closing) return closing;
    engine.prepareShutdown(preserve);
    // Let the shutdown RPC finish sending its reply before closing its listener.
    closing = new Promise((resolve) => setImmediate(resolve))
      .then(() => release(preserve))
      .finally(released.resolve);
    return closing;
  }

  async function close({ preserve = false } = {}) {
    return beginShutdown(preserve);
  }

  try {
    const ui = uiLauncher(journal, { lifetime: shutdownSignal });
    engine = new Engine(journal, {
      ...config,
      factory: (kind, { cwd } = {}) => createAdapter(kind, { cwd, modelCatalog }),
      onBackgroundError: audit,
      ...engineOptions,
      ui: engineOptions.ui || ui,
    });
    const access = createBridgeAccess(engine);
    subscriptions = createEventSubscriptions(journal);
    const buildId = sourceVersion();
    const { version } = readAppManifest();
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
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const principal = access.authenticate(req.headers);
      if (!principal) {
        res.writeHead(403).end();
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
    });
    await listenLoopback(server, port);
    server.on("error", audit);
    const address = `http://127.0.0.1:${server.address().port}`;
    const descriptor = {
      url: address,
      token: access.token,
      pid: process.pid,
      home,
      started_at: new Date().toISOString(),
    };
    journal.writeJson(join(home, "endpoint.json"), descriptor);
    try {
      chmodSync(join(home, "endpoint.json"), 0o600);
    } catch {}
    engine.mcpServers = (c, task) => {
      const capability = access.issue(c, task);
      return [
        {
          name: "agentsbridge",
          command: process.execPath,
          args: [join(projectRoot, "src/bridge/mcp.mjs")],
          env: [
            { name: "AGENTSBRIDGE_URL", value: address },
            { name: "AGENTSBRIDGE_TOKEN", value: capability },
            { name: "AGENTSBRIDGE_COLLAB_ID", value: c.id },
            { name: "AGENTSBRIDGE_EPOCH", value: String(task.epoch) },
            { name: "AGENTSBRIDGE_AGENT", value: task.to },
          ],
        },
      ];
    };
    engine.on("event", access.observe);
    engine.on("collaborationTerminal", access.revoke);
    return { server, journal, engine, descriptor, close, released: released.promise };
  } catch (error) {
    try {
      await release(true);
    } catch (cleanupError) {
      audit(cleanupError);
    }
    throw error;
  }
}
if (
  process.argv[1] &&
  import.meta.url ===
    new URL(`file:///${process.argv[1].replace(/\\/g, "/")}`).href
) {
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
