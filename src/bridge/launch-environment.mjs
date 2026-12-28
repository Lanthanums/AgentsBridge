/** @param {string} name */
export function environmentKey(name) {
  return process.platform === "win32" ? name.toUpperCase() : name;
}

// A copy of process.env loses Windows' case-insensitive lookups. Resolve
// overrides before spawn sorts the keys and keeps only the first spelling.
// An explicit undefined removes the inherited value and all its aliases.
/** @param {NodeJS.ProcessEnv[]} layers */
function environmentEntries(layers) {
  /** @type {Map<string, [string, string]>} */
  const entries = new Map();
  for (const layer of [process.env, ...layers]) {
    for (const [key, value] of Object.entries(layer)) {
      const id = environmentKey(key);
      if (value === undefined) entries.delete(id);
      else entries.set(id, [key, value]);
    }
  }
  return entries;
}

/** @param {...NodeJS.ProcessEnv} layers @returns {Record<string, string>} */
export function childEnvironment(...layers) {
  return Object.fromEntries(environmentEntries(layers).values());
}

// Selecting a packaged Node used to replace the inherited value in place.
// Preserve its Windows spelling for the daemon without changing the host.
/** @param {string} home @param {string} [nodePath] */
export function daemonLaunch(home, nodePath) {
  const entries = environmentEntries([{ AGENTSBRIDGE_HOME: home }]);
  const key = "AGENTSBRIDGE_NODE";
  const inherited = entries.get(key);
  if (nodePath) entries.set(key, [inherited?.[0] ?? key, nodePath]);
  return {
    command: nodePath || inherited?.[1] || process.execPath,
    env: Object.fromEntries(entries.values()),
  };
}

// Keep the worker's overrides, including explicit deletions. Only the profile
// used by resume checks and model discovery is pinned from the parent.
/** @param {NodeJS.ProcessEnv} overrides */
export function cursorEnvironment(overrides) {
  const env = { ...overrides };
  env.CURSOR_CONFIG_DIR = environmentEntries([env]).get("CURSOR_CONFIG_DIR")?.[1];
  return Object.freeze(env);
}

/** @param {string} home */
export function desktopEnvironment(home) {
  return childEnvironment({ AGENTSBRIDGE_HOME: home, ELECTRON_RUN_AS_NODE: undefined });
}

const assignmentFields = [
  "AGENTSBRIDGE_URL", "AGENTSBRIDGE_TOKEN", "AGENTSBRIDGE_COLLAB_ID",
  "AGENTSBRIDGE_EPOCH", "AGENTSBRIDGE_AGENT", "MESH_DEPTH",
];

/** @param {NodeJS.ProcessEnv} overrides */
export function workerEnvironment(overrides) {
  // A worker receives its entire identity from workerLaunchOptions. Discovery,
  // benchmarks and protocol probes only need access to the local CLI profile.
  const assigned = assignmentFields.every(key => overrides[key]?.trim());
  return childEnvironment(overrides, {
    ...Object.fromEntries(assignmentFields.map(key => [key, assigned ? overrides[key] : undefined])),
    AGENTSBRIDGE_DIAGNOSTIC: assigned ? undefined : "1",
    AGENTSBRIDGE_PARENT_PID: String(process.pid),
    ELECTRON_RUN_AS_NODE: undefined,
  });
}
