import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { desktopIpcChannels } from "../src/desktop/ipc-contract.mjs";
import { desktopRequests } from "../src/desktop/request-contract.mjs";
import { floaterSize } from "../src/desktop/window.mjs";
import { withDesktopHandle, withNativeProbe } from "./desktop-qa-fixture.mjs";
import { setWindowMinimized, waitForNote } from "./desktop-qa-geometry.mjs";
import { waitForStep } from "./verification-step.mjs";

/**
 * @typedef {import("./desktop-qa-target.mjs").DesktopQaWindow} DesktopQaWindow
 * @typedef {ReturnType<typeof import("./desktop-qa-http.mjs").controlDesktopRequests>} Requests
 * @typedef {ReturnType<typeof import("./desktop-qa-history.mjs").seedPagingHistory>["historical"]} Artifact
 */

/**
 * @param {import("./desktop-qa-fixture.mjs").NativeProbeScope} scope
 * @param {string} path
 */
function interruptNativeClose(scope, path) {
  return scope.evaluateHandle(({ window, replace, defer }, { size, channel, path }) => {
    const files = process.getBuiltinModule("node:fs/promises");
    const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
    /** @type {PromiseWithResolvers<void>} */
    const started = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const settled = Promise.withResolvers();
    /** @type {string[]} */
    const updates = [];
    let attempts = 0, active = true;
    /** @type {NodeJS.Timeout | undefined} */
    let settleTimer;
    /** @type {import("node:fs").ReadStream | undefined} */
    let hashing;
    /** @type {import("node:fs/promises").FileHandle | undefined} */
    let file;
    defer(() => {
      active = false;
      clearTimeout(settleTimer);
      started.resolve();
      settled.resolve();
      hashing?.destroy();
    });

    // Let the real file and abort signal reach the hash reader. Return one
    // byte, then hold subsequent reads until session shutdown destroys it.
    const open = files.open;
    defer(syncBuiltinESMExports);
    const restore = replace(files, "open", async (name, ...args) => {
      const handle = await open(name, ...args);
      if (!active || name !== path || file) return handle;
      file = handle;
      try {
        restore();
        syncBuiltinESMExports();
        const create = handle.createReadStream;
        replace(handle, "createReadStream", options => {
          const stream = create.call(handle, { ...options, highWaterMark: 1 });
          hashing = stream;
          const read = stream.read;
          let stalled = false;
          replace(stream, "read", size => {
            if (stalled) return null;
            const data = read.call(stream, size);
            if (data !== null) {
              stalled = true;
              started.resolve();
            }
            return data;
          });
          return stream;
        });
        return handle;
      } catch (error) {
        await handle.close();
        throw error;
      }
    });
    syncBuiltinESMExports();

    const contents = window.webContents;
    const send = contents.send;
    replace(contents, "send", (name, ...args) => {
      if (attempts && name === channel) updates.push(args[0].type);
      send.call(contents, name, ...args);
    });
    const write = window.setBounds;
    replace(window, "setBounds", (bounds, ...args) => {
      if (bounds.width === size.width && bounds.height === size.height && ++attempts === 1) {
        window.close();
        settleTimer = setTimeout(() => settled.resolve(), 80);
        return;
      }
      write.call(window, bounds, ...args);
    });
    return {
      started: started.promise,
      async repeatClose() {
        await settled.promise;
        if (!active) return;
        window.close();
        await new Promise(resolve => setTimeout(resolve, 30));
        return { attempts, updates, destroyed: window.isDestroyed() };
      },
      closed() {
        return { destroyed: hashing?.destroyed, closed: hashing?.closed, fd: file?.fd };
      },
    };
  }, { size: floaterSize, channel: desktopIpcChannels.update, path });
}

/** @param {DesktopQaWindow["page"]} page @param {string} id */
function pendingArtifacts(page, id) {
  return page.evaluateHandle(({ id, capabilities }) => {
    const open = (/** @type {boolean} */ folder) => window.bridge.openArtifact(id, folder).then(
      opened => opened ? "opened" : "cancelled",
      () => "cancelled",
    );
    const hash = open(false);
    /** @type {ReturnType<typeof open> | undefined} */
    let artifact;
    return {
      startSecond() { artifact = open(false); },
      async results() {
        return {
          pendingHash: await hash,
          pendingArtifact: await artifact,
          copy: await window.bridge.copy("fixture clipboard"),
          request: await window.bridge.request(capabilities, {}).then(() => "forwarded", () => "cancelled"),
          newArtifact: await open(true),
        };
      },
    };
  }, { id, capabilities: desktopRequests.capabilities });
}

/** @param {string} pipe */
async function assertNotReady(pipe) {
  const connection = createConnection({ path: pipe, signal: AbortSignal.timeout(2000) });
  connection.once("connect", () => connection.write("ping\n"));
  let presence = "";
  for await (const response of connection) presence += response.toString("utf8");
  assert.equal(presence, "", "a closing desktop still answered the readiness probe");
}

// The server must hold the close acknowledgement until every observer has
// finished inspecting the still-living window and restored its native hooks.
/**
 * @param {DesktopQaWindow} selected
 * @param {{requests: Requests, artifact: Artifact, profile: string, pipe: string}} fixture
 * @param {(verifyCancelled: () => Promise<void>) => Promise<void>} inspect
 */
export async function withClosingWindow(selected, { requests, artifact, profile, pipe }, inspect) {
  const { nativeWindow, page, app } = selected;
  await waitForNote(page);
  /** @type {PromiseWithResolvers<void>} */
  const exited = Promise.withResolvers();
  const onExit = () => exited.resolve();
  app.once("close", onExit);
  /** @type {ReturnType<Requests["holdRpc"]> | undefined} */
  let closeGate;
  try {
    await withNativeProbe(nativeWindow, scope => interruptNativeClose(scope, artifact.path), probe =>
      withDesktopHandle(pendingArtifacts(page, artifact.id), async pending => {
        await waitForStep(
          probe.evaluate(state => state.started), "the artifact hash stream did not start", 3000,
        );
        const artifactGate = requests.holdRpc();
        try {
          await pending.evaluate(state => state.startSecond());
          await waitForStep(artifactGate.arrived, "the artifact request did not arrive", 1000);
          await setWindowMinimized(selected, false);
          closeGate = requests.holdRpc();
          await page.evaluate(() => window.bridge.window("floater"));
          await waitForStep(closeGate.arrived, "the window close notification did not arrive", 1000);
          const windowState = await waitForStep(
            probe.evaluate(state => state.repeatClose()), "the interrupted resize did not settle", 1000,
          );
          assert.deepEqual(windowState, { attempts: 1, updates: [], destroyed: false });
          assert.equal(JSON.parse(readFileSync(profile, "utf8")).floating, false);
          await assertNotReady(pipe);
          await inspect(async () => {
            requests.allowRpc();
            artifactGate.release();
            const operations = await waitForStep(
              pending.evaluate(state => state.results()), "the closing window did not reject desktop actions", 1000,
            );
            assert.deepEqual(operations, {
              pendingHash: "cancelled", pendingArtifact: "cancelled", copy: false, request: "cancelled",
              newArtifact: "cancelled",
            });
            assert.deepEqual(await probe.evaluate(state => state.closed()), { destroyed: true, closed: true, fd: -1 });
          });
        } finally {
          artifactGate.release();
        }
      }),
    );
    closeGate?.release();
    await waitForStep(exited.promise, "the window did not exit after the close acknowledgement");
  } finally {
    closeGate?.release();
    app.off("close", onExit);
  }
}
