import type { DesktopBridge, DesktopRequest, ModelCatalog } from "../desktop/renderer-api";
import { desktopRequests } from "../desktop/request-contract.mjs";
import { createReferenceReader } from "./content-references.ts";

type Reader = Pick<DesktopBridge, "request">;
type Cancel = typeof desktopRequests.cancelModelOptions | typeof desktopRequests.cancelTaskEvents;

// The local owner has already retired the read. A disconnected receiver
// cannot change its outcome or replace an unrelated notice in the note.
export async function cancelDesktopRead(api: Reader, ...args: DesktopRequest<Cancel>) {
  try {
    await (api.request<Cancel>).apply(api, args);
  } catch {}
}

type CatalogQuery = { agent: string; cwd?: string; model?: string };

export function createRendererReads(api: Reader) {
  const readReference = createReferenceReader((path, sha256) =>
    api.request(desktopRequests.readRef, { path, ...(sha256 === undefined ? {} : { sha256 }), missing_as_null: true }),
  );

  async function readCatalog(query: CatalogQuery, signal: AbortSignal): Promise<ModelCatalog> {
    signal.throwIfAborted();
    const readId = crypto.randomUUID();
    const cancel = () => void cancelDesktopRead(api, desktopRequests.cancelModelOptions, { read_id: readId });
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await api.request(desktopRequests.modelOptions, {
        read_id: readId,
        to: query.agent,
        cwd: query.cwd,
        model: query.model,
      });
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  return { readReference, readCatalog };
}
