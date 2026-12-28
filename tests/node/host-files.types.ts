import { stagedRuntimeFiles, verifyBuildStamp, verifyStagedBuild, writeBuildStamp } from "../../scripts/build-stamp.mjs";
import { buildNative, verifyNativeBuild } from "../../scripts/build-native.mjs";
import { isSha256 } from "../../scripts/artifact-files.mjs";
import { replaceGeneratedDirectory } from "../../scripts/generated-directory.mjs";
import { withAsyncCleanup, withSyncCleanup } from "../../src/bridge/system-errors.mjs";
import { publishFile } from "../../src/bridge/file-publication.mjs";
import { nativeHelpers, nativeExecutable, readNativeManifest } from "../../src/bridge/native-helpers.mjs";
import { containsPath } from "../../src/bridge/path-containment.mjs";
import { desktopExecutable, loadRuntime, serializeRuntimeDescriptor } from "../../src/bridge/runtime-descriptor.mjs";
import { hasDesktopEntry, readAppManifest } from "../../src/bridge/version.mjs";

const descriptor = loadRuntime("project");
publishFile("out", new Uint8Array([1]), undefined, { mode: 0o600 });
const checkPublication = publishFile("out", serializeRuntimeDescriptor(descriptor), ".stage", { beforeReplace() {}, checkOutput() {} });
checkPublication() satisfies undefined;
// @ts-expect-error The staging file must not be published ahead of an async callback.
publishFile("out", "text", undefined, { beforeReplace: async () => {} });
// @ts-expect-error A delayed check cannot protect a synchronous file replacement.
publishFile("out", "text", undefined, { checkOutput: async () => {} });
containsPath("project", desktopExecutable("project"));
hasDesktopEntry("project", readAppManifest("manifest"));
nativeExecutable("project", nativeHelpers.jobHost);
readNativeManifest("project", nativeHelpers.windowInput).file.toLowerCase();
// @ts-expect-error Missing descriptor fields require fallback when resolving an executable.
descriptor.node.trim();
// @ts-expect-error Configuration written by the host must contain strings.
serializeRuntimeDescriptor({ electron: 1 });
// @ts-expect-error The caller must serialize a record before publication.
publishFile("out", { delivered: true });
// @ts-expect-error A publication hook is a function.
publishFile("out", "text", undefined, { beforeReplace: true });
// @ts-expect-error Pick a registered helper, including its manifest, instead of combining names.
nativeExecutable("project", { ...nativeHelpers.jobHost, manifest: "window-input.json" });
// @ts-expect-error Development dependencies are not part of the published manifest.
readAppManifest().devDependencies;
// @ts-expect-error Path containment compares filesystem paths.
containsPath("project", new URL("file:///other"));

(await withAsyncCleanup(async () => "result", async () => {})).toUpperCase();
// @ts-expect-error The asynchronous operation is not complete until the cleanup settles.
withAsyncCleanup(() => "result", () => {}).toUpperCase();
// @ts-expect-error An asynchronous cleanup must be an action, not an already started promise.
withAsyncCleanup(() => "result", Promise.resolve());
withSyncCleanup(() => {}, () => {});
// @ts-expect-error Synchronous cleanup must wait for a completed synchronous write.
withSyncCleanup(async () => {}, () => {});
// @ts-expect-error A delayed close cannot be used to confirm publication.
withSyncCleanup(() => {}, async () => {});

withSyncCleanup(() => new Uint8Array(4), () => {}).byteLength;
replaceGeneratedDirectory("project", "dist/desktop", (next) => next).toUpperCase();
replaceGeneratedDirectory("project", "dist/ui", () => {});
replaceGeneratedDirectory("project", "out", next => next, directory => { directory.trim(); });
// @ts-expect-error Check the completed output before each synchronous rename.
replaceGeneratedDirectory("project", "out", () => "digest", async () => {});
// @ts-expect-error The directory can be published only when all writes have finished.
replaceGeneratedDirectory("project", "out", async () => {});
// @ts-expect-error A promise is not a synchronously computed digest.
replaceGeneratedDirectory("project", "out", () => Promise.resolve("digest"));

const nativeRecord: unknown = JSON.parse("{}");
verifyNativeBuild("project", nativeRecord);
Object.values(nativeRecord).every(isSha256);
// @ts-expect-error Receipts index hashes by relative path, not by numeric digest.
Object.values(buildNative("project"))[0]?.toFixed();
// @ts-expect-error A validated native receipt cannot have a boolean hash.
nativeRecord["jobhost.exe"] = true;

const receipt = verifyBuildStamp("project");
writeBuildStamp("project", receipt);
verifyStagedBuild("project", "stage", receipt);
// @ts-expect-error A staged receipt must describe all three kinds of build inputs.
writeBuildStamp("project", { output: receipt.output, source: receipt.source });
// @ts-expect-error The staged list is part of the recipe, shared across checks and copying.
stagedRuntimeFiles.push("unchecked.mjs");
// @ts-expect-error Directory digests have text values.
receipt.output["dist/ui"] = 123;
