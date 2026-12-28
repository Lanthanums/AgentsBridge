import { requestDshIdentity } from "./dsh.mjs";
import { usesGoogleAcp } from "../agents.mjs";
import { createAcpConfiguration } from "./acp-configuration.mjs";
import { readRpcPages } from "./rpc-pages.mjs";

/**
 * @typedef {import("../process.mjs").Rpc} Rpc
 * @typedef {import("./acp-profile.mjs").AcpCapabilities} Capabilities
 * @typedef {import("./acp-configuration.mjs").Start} Start
 * @param {Pick<Rpc, "request">} rpc
 * @param {string} cwd
 * @param {string} sessionId
 */
async function hasAcpSession(rpc, cwd, sessionId) {
  const pages = readRpcPages(rpc, "session/list", { cwd }, {
    repeatedCursorError: "ACP_SESSION_CURSOR_REPEATED",
  });
  for await (const { sessions } of pages) {
    if (sessions == null) continue;
    if (!Array.isArray(sessions)) throw new Error("RPC_PAGE_INVALID: session/list");
    if (sessions.some((session) => session?.sessionId === sessionId)) return true;
  }
  return false;
}

/**
 * @param {Rpc} rpc
 * @param {import("../agents.mjs").WorkerKind} kind
 * @param {string | null} [requestedId]
 */
export function createAcpSession(rpc, kind, requestedId) {
  const configuration = createAcpConfiguration(rpc, kind);
  const google = usesGoogleAcp(kind);
  let replaying = google && Boolean(requestedId);
  let acknowledged = false;
  /** @type {Error | undefined} */
  let mismatch;
  /** @type {(() => void) | undefined} */
  let wake;

  /** @param {import("../process.mjs").RpcNotification} message */
  function observe(message) {
    if (message.method !== "session/update") return;
    const params = /** @type {{sessionId?: unknown, update?: Record<string, unknown>} | null} */ (message.params);
    // A resumed session is pinned even during initialize. A new session is pinned
    // when the response frame is parsed, before open() resolves.
    const id = params?.sessionId;
    const expected = requestedId || configuration.sessionId;
    if (expected && id !== expected) {
      mismatch = new Error(`RESUME_ID_MISMATCH expected=${expected} returned=${id}`);
      rpc.invalidate(mismatch);
      return;
    }
    const update = params?.update;
    if (typeof update?.sessionUpdate !== "string" || !update.sessionUpdate.trim()) return;
    if (requestedId) {
      // Pin identity from startup, but do not credit a pre-resume frame as proof.
      if (!configuration.sessionId) return;
      acknowledged = true;
      wake?.();
    }
    const updated = configuration.observe(message);
    if (replaying) return;
    return updated ? "configuration" : update;
  }

  async function waitForAcknowledgement() {
    /** @type {PromiseWithResolvers<void>} */
    const { promise, resolve } = Promise.withResolvers();
    const finish = () => resolve();
    wake = finish;
    rpc.once("dead", finish);
    const timer = setTimeout(finish, 3000);
    try {
      await promise;
    } finally {
      wake = undefined;
      rpc.off("dead", finish);
      clearTimeout(timer);
    }
  }

  /** @param {string} requestedId @param {Capabilities} capabilities @param {Start} params */
  async function restore(requestedId, capabilities, { cwd, mcpServers }) {
    const { resume, loadSession, list } = capabilities;
    if (!resume && !(google && loadSession))
      throw new Error("RESUME_NOT_PROBED");
    if (
      (!google || list) &&
      !(await hasAcpSession(rpc, cwd, requestedId))
    )
      throw new Error(`RESUME_NOT_FOUND: ${requestedId}`);

    const opened = await configuration.open(
      resume ? "session/resume" : "session/load",
      { sessionId: requestedId, cwd, mcpServers },
      30000,
    );
    if (mismatch) throw mismatch;
    if (opened.sessionId !== requestedId)
      throw new Error(`RESUME_ID_MISMATCH: ${opened.sessionId}`);
    if (google && opened.idReported) acknowledged = true;
    if (!acknowledged) {
      const confirmation = configuration.confirmSession();
      if (confirmation) await confirmation;
    }
    if (kind === "dsh" && !acknowledged) await requestDshIdentity(rpc, requestedId);
    if (!acknowledged && !rpc.dead) await waitForAcknowledgement();
    if (mismatch) throw mismatch;
    const cause = rpc.terminalError;
    if (cause || !acknowledged)
      throw new Error(
        `RESUME_ID_UNVERIFIABLE: ${cause?.message || "no session-tagged acknowledgement"}`,
        { cause },
      );
    replaying = false;
    return opened;
  }

  return {
    configuration,
    observe,
    /** @param {Capabilities} capabilities @param {Start} params */
    open(capabilities, params) {
      return requestedId
        ? restore(requestedId, capabilities, params)
        : configuration.open("session/new", params, 30000);
    },
  };
}
