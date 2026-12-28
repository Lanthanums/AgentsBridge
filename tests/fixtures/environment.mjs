import { createProbeEnvironment } from "../../scripts/verification-run.mjs";

// Test cleanup hooks run in registration order. Helpers in the same test
// need a single snapshot, while a subtest restores its parent's values.
const scopes = new WeakMap();

export function fixtureEnvironment(t, values) {
  let scope = scopes.get(t);
  if (!scope) {
    scope = createProbeEnvironment();
    t.after(scope.restore);
    scopes.set(t, scope);
  }
  scope.configure(values);
}

export function fixtureTempDirectory(t, directory) {
  fixtureEnvironment(t, { TMPDIR: directory, TMP: directory, TEMP: directory });
}
