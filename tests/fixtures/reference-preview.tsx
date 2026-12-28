import type { DesktopParams, DesktopResults } from "../../src/desktop/renderer-api";
import { desktopRequests } from "../../src/desktop/request-contract.mjs";
import type { ReferenceControls } from "./reference-controls";
import { createRoot } from "react-dom/client";
import { createRendererReads } from "../../src/ui/renderer-reads";
import { RendererReads } from "../../src/ui/use-renderer-reads";
import { TimelineMessage } from "../../src/ui/MessageViews";

const container = document.getElementById("root");
if (!container) throw new Error("Missing reference preview container");
const root = createRoot(container);
const reads: PromiseWithResolvers<DesktopResults["readRef"]>[] = [];
const copies: string[] = [];
const referencePath = "fixture-content";

function select(version: string, withReference = true) {
  const message = {
    id: "stable-id", seq: 1, collab_id: "fixture", from: "codex", to: "kimi",
    type: "result", time: "2026-12-01T00:00:00Z",
    body: version === "empty" ? "" : version + " summary",
    ...(withReference ? { full_ref: {
      path: referencePath, sha256: version,
      ...(version === "legacy" ? {} : { bytes: version === "empty" ? 0 : 100 }),
    } } : {}),
  };
  root.render(
    <RendererReads value={rendererReads}>
      <TimelineMessage
        key={message.id}
        message={message}
        fresh={false}
        onDetails={() => {}}
        onCopy={(text) => void bridge.copy(text)}
      />
    </RendererReads>,
  );
}

const bridge = {
  request(method: typeof desktopRequests.readRef, params: DesktopParams["readRef"]) {
    if (method !== desktopRequests.readRef || params.path !== referencePath || params.missing_as_null !== true)
      throw new Error("Unexpected reference request");
    const read = Promise.withResolvers<DesktopResults["readRef"]>();
    reads.push(read);
    return read.promise;
  },
  async copy(text: string) {
    copies.push(text);
    return true;
  },
};

const referencePreview: ReferenceControls = {
  select,
  respond(index, text, fails) {
    const read = reads[index];
    if (!read) throw new Error("Missing reference read " + index);
    if (fails) read.reject(new Error(text ?? "Missing reference"));
    else read.resolve(text);
  },
  get readCount() { return reads.length; },
  get copies() { return copies.slice(); },
};

Object.assign(window, { bridge, referencePreview });
const rendererReads = createRendererReads(window.bridge);
