import { syncBuiltinESMExports } from "node:module";

// Named imports do not follow changes to a builtin's default export.
// Keep a test's replacements together so nested overrides unwind in reverse.
const scopes = new WeakMap();

function scopeFor(t) {
  let scope = scopes.get(t);
  if (!scope) {
    t.after(() => restoreBuiltins(t, { resetTimers: true }));
  }
  if (!scope || scope.disposed) {
    scope = new DisposableStack();
    scopes.set(t, scope);
  }
  return scope;
}

// MockTimers changes the default timer exports, but already imported
// bindings such as node:timers/promises.setTimeout still point to real time.
export function mockTimerExports(t, apis) {
  const scope = scopeFor(t);
  t.mock.timers.enable({ apis });
  // Restore a spy on the fake clock before resetting the clock itself.
  scope.defer(() => t.mock.timers.reset());
  syncBuiltinESMExports();
  return t.mock.timers;
}

export function replaceBuiltin(t, module, name, replacement) {
  const scope = scopeFor(t);
  const original = module[name];
  scope.defer(() => { module[name] = original; });
  module[name] = replacement;
  syncBuiltinESMExports();
  return replacement;
}

export function mockBuiltin(t, module, name, ...args) {
  // A method mock would rewrite the property again on automatic mock reset.
  return replaceBuiltin(t, module, name, t.mock.fn(module[name], ...args));
}

// Use this only when the rest of the test needs the original functions.
export function restoreBuiltins(t, { resetTimers = false } = {}) {
  const scope = scopes.get(t);
  if (!scope) return;
  try {
    scope.dispose();
  } finally {
    // Also reset clocks enabled by Node tests directly. Otherwise named
    // exports may still point to them after Node's automatic timer cleanup.
    if (resetTimers) t.mock.timers.reset();
    syncBuiltinESMExports();
  }
}
