import { CatalogGate, createModelCatalog } from "../../src/bridge/execution-options.mjs";

const catalog = createModelCatalog();
const response = await catalog.query({ to: "cursor", cwd: "." }, {
  signal: new AbortController().signal,
  onCleanupFailure(failure) {
    failure.retry() satisfies Promise<void>;
    // @ts-expect-error One reader cannot change the cleanup required by all the others.
    failure.error = undefined;
  },
});
response.models[0]?.label.toUpperCase();
// @ts-expect-error Cached model data is shared and immutable.
response.models.splice(0);
// @ts-expect-error Refresh flags never come from truthy strings.
catalog.query({ to: "cursor", refresh: "false" });
// @ts-expect-error A launch specification requires an executable identity.
catalog.query({ to: "kimi", specs: { kimi: { available: true } } });
const release = await new CatalogGate().acquire();
release();
// @ts-expect-error A release transfers one lease, never a caller-selected count.
release(2);
await catalog.close();

// @ts-expect-error Directory probes have no access to the worker's launch credentials.
catalog.query({ to: "cursor", env: { AGENTSBRIDGE_TOKEN: "fixture" } });
// @ts-expect-error A Cursor profile is a path or an explicit null to clear inheritance.
catalog.query({ to: "cursor", cursorConfig: true });
