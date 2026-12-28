import { ArtifactOperations } from "../../src/bridge/artifact-operations.mjs";
import { artifactFileAtRevision, readArtifactFile, readFilePrefix, verifyArtifactFile } from "../../src/bridge/artifact-files.mjs";
import { decodeReferenceText, publishContentBlob, readBridgeReference, replayBlobDigest } from "../../src/bridge/content-blobs.mjs";

const stored = publishContentBlob(".", {}, "json");
const bytes = Buffer.from("{}");
const complete: boolean = readFilePrefix(1, 10, bytes, chunk => { void chunk.length; });
void complete;
// @ts-expect-error Prefix visitors cannot keep a pending read on the shared buffer.
readFilePrefix(1, 10, bytes, async () => {});
decodeReferenceText(bytes, stored.sha256);
decodeReferenceText(bytes, replayBlobDigest(stored.path));
// @ts-expect-error Integrity checks must precede lossy text decoding.
decodeReferenceText("already decoded", stored.sha256);
// @ts-expect-error A caller must decide if the reference requires verification.
decodeReferenceText(bytes);
// @ts-expect-error The writer only produces the supported text and JSON formats.
publishContentBlob(".", bytes, "../file");
const grant = { signal: new AbortController().signal, authorize: (handoff: boolean) => !handoff };
const text: string = await readBridgeReference(".", stored.path, grant);
void text;
// @ts-expect-error A live path needs the store and the authorization policy.
readBridgeReference(stored.path, grant);
// @ts-expect-error A reader cannot omit the grant check for a legacy file.
readBridgeReference(".", stored.path, { signal: grant.signal });
// @ts-expect-error A promise is not a completed authorization decision.
readBridgeReference(".", stored.path, { ...grant, authorize: async () => true });

const result = await readArtifactFile(stored.path);
artifactFileAtRevision(stored.path, result.revision);
const check = await verifyArtifactFile(stored);
if (check) check();
// @ts-expect-error A revision must include file identity and nanosecond timestamps.
artifactFileAtRevision(stored.path, { size: 1 });
// @ts-expect-error A reader cannot open an unverified path alone.
await verifyArtifactFile({ path: stored.path });
// @ts-expect-error An invalidated file does not return a last-use check.
check();

declare const files: ReturnType<typeof import("../../src/bridge/deliverables.mjs").createDeliverables>;
declare const historical: import("../../src/projection").ContentReference;
const signal = new AbortController().signal;
const verified = await files.verifyForReview(stored, signal);
verified();
// @ts-expect-error An unverified historical reference may lack its digest.
await files.readHandoff(historical, signal);
// @ts-expect-error An independent acceptance must be abortable.
await files.verifyForReview(stored);
// @ts-expect-error A handoff is bound to both location and content.
await files.readHandoff({ sha256: stored.sha256 }, signal);

const operations = new ArtifactOperations();
const published: Promise<void>[] = operations.deliveryPublications("c");
await Promise.all(published);
const delivery = operations.deliver("c", "t", async ({ read, publish }) => {
  const captured = await read((signal) => files.capture(".", "file", { shared: true, summary: "", signal }));
  return publish(() => captured.artifact.sha256);
});
const digest: string = await delivery;
digest.toUpperCase();
// @ts-expect-error Publication does not expose the eventual result.
const late: Promise<string>[] = operations.deliveryPublications("c");
void late;
// @ts-expect-error The wait set can contain unrelated result types.
const all: string[] = await Promise.all(operations.pending());
void all;
// @ts-expect-error Invalidation must include a reason.
operations.cancelReview("c", "r");
// @ts-expect-error A delivery is bound to its source task.
operations.deliver("c", () => "wrong");
