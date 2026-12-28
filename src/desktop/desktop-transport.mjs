import { ensureBridge } from "#bridge/client.mjs";
import { projectRoot } from "#bridge/discover.mjs";
import { loadRuntime } from "#bridge/runtime-descriptor.mjs";

/**
 * @typedef {Pick<Awaited<ReturnType<typeof ensureBridge>>, "call" | "subscribe">} Client
 * @typedef {import("./request-contract.mjs").ForwardMethod} ForwardMethod
 * @typedef {Pick<import("./renderer-api").DesktopParams, ForwardMethod> &
 *   import("../session-requests").SessionRequests & {
 *     taskEvents: {read_id?: never, collab_id?: never},
 *     readRef: {missing_as_null?: never},
 *     modelOptions: {read_id?: never, refresh?: never}
 *   }} DesktopCalls
 * @typedef {keyof DesktopCalls} DesktopRpc
 * @typedef {Parameters<Client["call"]>[2]} Options
 * @typedef {{[M in DesktopRpc]: {} extends DesktopCalls[M]
 *   ? [method: M, params?: DesktopCalls[M], options?: Options]
 *   : [method: M, params: DesktopCalls[M], options?: Options]}[DesktopRpc]} CallArgs
 * @typedef {Pick<Client, "subscribe"> & {
 *   ensureBridge(): Promise<void>,
 *   call(...args: CallArgs): ReturnType<Client["call"]>
 * }} DesktopTransport
 */

// A window keeps the runtime it started with, including across reconnects.
function desktopConnector() {
  const { node } = loadRuntime(projectRoot);
  return () => ensureBridge(node);
}

/**
 * The bridge client coalesces handshakes. The desktop owns how long the
 * resulting connection can be reused by its requests and event stream.
 * @param {() => Promise<Client>} [connect]
 * @returns {DesktopTransport}
 */
export function createDesktopTransport(connect = desktopConnector()) {
  /** @type {Promise<Client> | undefined} */
  let current;

  /** @param {Promise<Client>} binding */
  function retire(binding) {
    if (current === binding) current = undefined;
  }

  function verify() {
    // Publish the pending verification first. No fallback to a stale binding.
    const binding = Promise.resolve().then(connect);
    current = binding;
    void binding.catch(() => retire(binding));
    return binding;
  }

  return {
    async ensureBridge() {
      await verify();
    },
    async call(...args) {
      const [method, params, options] = args;
      options?.signal?.throwIfAborted();
      const client = await (current ?? verify());
      options?.signal?.throwIfAborted();
      return client.call(method, params, options);
    },
    async subscribe(after, receive, options) {
      options?.signal?.throwIfAborted();
      const binding = current ?? verify();
      const client = await binding;
      options?.signal?.throwIfAborted();
      try {
        return await client.subscribe(after, receive, options);
      } finally {
        retire(binding);
      }
    },
  };
}
