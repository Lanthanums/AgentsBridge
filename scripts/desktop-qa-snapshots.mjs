import assert from "node:assert/strict";
import { withAsyncCleanup } from "../src/bridge/system-errors.mjs";
import { desktopIpcChannels } from "../src/desktop/ipc-contract.mjs";
import { desktopRequests } from "../src/desktop/request-contract.mjs";
import { withDesktopHandle, withDesktopProbe } from "./desktop-qa-fixture.mjs";
import { requestCollaborationSelection, waitForPagingSelection } from "./desktop-qa-history.mjs";
import { waitForStep } from "./verification-step.mjs";

/**
 * @typedef {import("./desktop-qa-target.mjs").DesktopQaWindow} DesktopQaWindow
 * @typedef {ReturnType<typeof import("./desktop-qa-http.mjs").controlDesktopRequests>} Requests
 */

/** @param {DesktopQaWindow["page"]} page @param {Requests} requests @param {string} id */
export async function verifySharedSnapshots(page, requests, id) {
  const gate = requests.holdRpc();
  await withAsyncCleanup(() => withDesktopHandle(
    page.evaluateHandle(async ({ method, id }) => {
      const calls = Promise.all(Array.from({ length: 3 }, async () => window.bridge.snapshot()));
      // Keep the rejection on the original promise while IPC is gated.
      void calls.catch(() => {});
      // Selection is unchanged. Its acknowledgement follows all three
      // invocations without depending on their history response.
      await window.bridge.request(method, { id });
      return { calls };
    }, { method: desktopRequests.selected, id }),
    async pending => {
      await waitForStep(gate.arrived, "the shared history request did not arrive");
      gate.release();
      const [first, ...others] = await waitForStep(
        pending.evaluate(state => state.calls), "the shared snapshots did not return",
      );
      assert.ok(first);
      assert.equal(others.length, 2);
      assert.equal(first.selected, id);
      for (const result of others) {
        assert.equal(result.cursor, first.cursor);
        assert.equal(result.selected, first.selected);
        assert.deepEqual(result.collaboration, first.collaboration);
        assert.deepEqual(result.history, first.history);
      }
    },
  ), gate.release);
}

/**
 * @param {DesktopQaWindow} selected
 * @param {Pick<Awaited<ReturnType<typeof import("./desktop-qa-interaction.mjs").observeDesktopInteraction>>, "reload">} interaction
 */
export async function verifyStaleBootstrap({ nativeWindow, page }, interaction) {
  const snapshot = await page.evaluate(() => window.bridge.snapshot());
  assert.equal(snapshot.selected, "history-39");
  // A WebContents handler takes precedence for this one window. Consume
  // exactly one startup request and leave the application's route intact.
  const barrier = await nativeWindow.evaluateHandle((window, { snapshot, channel }) => {
    const contents = window.webContents;
    const ipc = contents.ipc;
    /** @type {PromiseWithResolvers<void>} */
    const arrived = Promise.withResolvers();
    /** @type {PromiseWithResolvers<typeof snapshot>} */
    const reply = Promise.withResolvers();
    let registered = false;
    function detach() {
      if (!registered) return;
      ipc.removeHandler(channel);
      registered = false;
    }
    function release() {
      reply.resolve(snapshot);
    }
    ipc.handle(channel, event => {
      if (contents.isDestroyed() || event.sender !== contents || !event.senderFrame || event.senderFrame !== contents.mainFrame)
        throw new Error("Unexpected startup snapshot sender");
      detach();
      arrived.resolve();
      return reply.promise;
    });
    registered = true;
    return {
      arrived: arrived.promise, release,
      stop() {
        try {
          detach();
        } finally {
          arrived.resolve();
          release();
        }
      },
    };
  }, { snapshot, channel: desktopIpcChannels.snapshot });

  await withDesktopProbe(barrier, async () => {
    await interaction.reload();
    await waitForStep(
      barrier.evaluate(state => state.arrived), "the startup snapshot did not arrive",
    );
    await requestCollaborationSelection(page, "history-33");
    await waitForPagingSelection(page, "history-33");
    await barrier.evaluate(state => state.release());
    await page.waitForTimeout(300);
    assert.equal(
      await page.getByLabel("选择合作").inputValue(), "history-33",
      "a stale startup IPC reply replaced the published selection",
    );
  });
  // A fresh read must reflect the real session, not the fixture response.
  const current = await waitForStep(
    page.evaluate(() => window.bridge.snapshot()), "the live snapshot route did not resume",
  );
  assert.equal(current.selected, "history-33");
}
