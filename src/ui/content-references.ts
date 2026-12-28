import { isContentPath } from "../bridge/artifact-events.mjs";
import type { ContentReference } from "../projection";
import { desktopErrorMessage, replayMissingReference } from "../desktop/request-contract.mjs";

export type MessageContent = {
  body?: string;
  formattedBody?: true;
  full_ref?: ContentReference | null;
};
type OptionalReference = ContentReference | null | undefined;
export type ReferenceResult =
  | { status: "ready"; text: string }
  | { status: "failed"; error: string }
  | { status: "missing" };
export type ReferenceRead = { status: "pending" } | ReferenceResult;

const utf8 = new TextEncoder();

// A path-only recording has one unversioned key. Never stringify
// arbitrary event data or let malformed metadata share that key.
export function isReadableReference(ref: OptionalReference): ref is ContentReference & { readonly path: string } {
  return isContentPath(ref?.path) && (ref?.sha256 == null || typeof ref.sha256 === "string");
}

// Undefined means the inline text is complete. Null means the original
// is needed but this record has no path that the desktop can read.
export function messageContentReference({ body, formattedBody, full_ref }: MessageContent) {
  // Message events store the entire text or a prefix. Only a matching UTF-8
  // length proves that no additional text needs to be read from the reference.
  // Formatted fragments may match the byte count by coincidence.
  if (!formattedBody && (full_ref == null || full_ref.bytes === utf8.encode(body ?? "").length)) return;
  return isReadableReference(full_ref) ? full_ref : null;
}

type ReferenceView = {
  text?: string;
  missing?: string;
  error?: string;
  action?: "read" | "pending" | "retry";
};

// Only a readable version can own a result or offer a retry. A zero-byte
// success and a failure with an empty diagnostic are both meaningful.
export function referenceView(
  reference: OptionalReference,
  result: ReferenceRead | null | undefined,
): ReferenceView {
  if (!isReadableReference(reference)) return {};
  switch (result?.status) {
    case "ready": return { text: result.text };
    case "missing": return { missing: replayMissingReference, action: "retry" };
    case "failed": return { error: result.error, action: "retry" };
    case "pending": return { action: "pending" };
    default: return { action: "read" };
  }
}

// A visible prefix is not necessarily safe to copy as the original. The
// detail panel keeps the prefix next to a separate missing-reference notice.
export function messageBodyText(
  { body }: MessageContent,
  reference: OptionalReference,
  result: ReferenceRead | null | undefined,
) {
  const { text, missing, error, action } = referenceView(reference, result);
  return {
    detail: text ?? body,
    preview: text ?? missing ?? (body || "（空消息）"),
    copyText: reference === undefined ? body ?? "" : text,
    failure: reference === null || error !== undefined ? "完整正文暂时无法读取" : undefined,
    missing,
    error,
    action,
  };
}

export function contentReferenceKey(ref: OptionalReference) {
  return isReadableReference(ref) ? JSON.stringify([ref.path, ref.sha256 ?? null]) : null;
}

export function createReferenceReader(load: (path: string, sha256?: string) => Promise<string | null>) {
  const pending = new Map<string, Promise<ReferenceResult>>();
  return (ref: OptionalReference): Promise<ReferenceResult> => {
    const path = ref?.path;
    const sha256 = ref?.sha256 ?? undefined;
    const key = contentReferenceKey(ref);
    if (!path || key === null) return Promise.resolve({ status: "missing" });
    const existing = pending.get(key);
    if (existing) return existing;
    const request = Promise.resolve()
      .then(async (): Promise<ReferenceResult> => {
        try {
          const text = await load(path, sha256);
          return text === null ? { status: "missing" } : { status: "ready", text };
        } catch (error) {
          return { status: "failed", error: desktopErrorMessage(error) };
        }
      })
      .finally(() => { pending.delete(key); });
    pending.set(key, request);
    return request;
  };
}

// Selection lifetime is local to one panel. The underlying read can still be
// shared with a preview or a subsequent selection of the same reference.
export function createDetailReads(
  load: (ref: ContentReference) => Promise<ReferenceResult>,
  publish: (key: string, result: ReferenceRead) => void,
) {
  let generation = 0;
  return {
    clear() {
      generation++;
    },
    async read(ref: OptionalReference) {
      const key = contentReferenceKey(ref);
      if (!ref || key === null) return;
      const selection = generation;
      publish(key, { status: "pending" });
      const result = await load(ref);
      if (generation === selection) publish(key, result);
    },
  };
}
