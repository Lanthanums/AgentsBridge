import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);

// WMI process identities are unsigned. Node's signal interface accepts
// only positive signed targets here. PID zero is a root marker in ancestry.
/** @param {unknown} pid @returns {pid is number} */
export function isProcessId(pid) {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 && pid <= 0xffffffff;
}

/** @param {unknown} pid @returns {pid is number} */
export function isSignalPid(pid) {
  return isProcessId(pid) && pid <= 0x7fffffff;
}

// Signal zero checks presence only. Access denied and malformed markers must
// never confirm termination or address a process group.
/** @param {unknown} pid */
export function processPresence(pid) {
  if (!isSignalPid(pid)) return "unknown";
  try {
    process.kill(pid, 0);
    return "running";
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH" ? "exited" : "unknown";
  }
}

/**
 * @typedef {{
 *   ProcessId: number, ParentProcessId: number, CreatedUtc?: string | null,
 *   Name?: string | null, WorkingSetSize?: number | string | null,
 *   KernelModeTime?: number | string | null, UserModeTime?: number | string | null
 * }} ProcessEntry
 */

// JSON from the native command is untyped. Protected processes can omit
// optional fields. Identity and parent columns must always be numeric.
/** @param {unknown} value @returns {value is ProcessEntry} */
function isProcessEntry(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = /** @type {Record<string, unknown>} */ (value);
  return typeof row.ProcessId === "number" && typeof row.ParentProcessId === "number" &&
    (row.CreatedUtc == null || typeof row.CreatedUtc === "string") &&
    (row.Name == null || typeof row.Name === "string") &&
    [row.WorkingSetSize, row.KernelModeTime, row.UserModeTime].every(
      (counter) => counter == null || typeof counter === "number" || typeof counter === "string",
    );
}

// WMI emits UTC round-trip strings. Validate the calendar and fixed width
// but retain the original four digits beyond JS millisecond precision.
/** @param {string} value */
function validCreationTime(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, -1) === value.slice(0, -5);
}

// Binding and resource sampling must agree on process identity. A duplicate
// cannot be resolved by choosing whichever row happened to arrive last.
/** @param {readonly ProcessEntry[]} rows */
export function indexProcessSnapshot(rows) {
  /** @type {Map<number, ProcessEntry>} */
  const processes = new Map();
  for (const row of rows) {
    const { ProcessId: pid, ParentProcessId: parent, CreatedUtc: birth } = row;
    if ((pid !== 0 && !isProcessId(pid)) || (parent !== 0 && !isProcessId(parent)) || processes.has(pid))
      throw new Error("PROCESS_SNAPSHOT_INVALID");
    if (birth != null && !validCreationTime(birth)) throw new Error("PROCESS_CREATION_TIME_UNAVAILABLE");
    processes.set(pid, row);
  }
  return processes;
}

/**
 * @param {{ resources?: boolean, signal?: AbortSignal }} [options]
 * @returns {Promise<ProcessEntry[]>}
 */
export async function windowsProcessSnapshot({ resources = false, signal } = {}) {
  if (process.platform !== "win32")
    throw new Error("PROCESS_BINDING_UNSUPPORTED_PLATFORM");
  const counters = resources ? "WorkingSetSize,KernelModeTime,UserModeTime," : "";
  const { stdout } = await exec(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name," + counters +
        "@{Name='CreatedUtc';Expression={if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') }}} | ConvertTo-Json -Compress",
    ],
    { windowsHide: true, timeout: 5000, signal, maxBuffer: (resources ? 4 : 2) * 1024 * 1024 },
  );
  const value = /** @type {unknown} */ (JSON.parse(stdout));
  const rows = Array.isArray(value) ? value : [value];
  if (!rows.every(isProcessEntry)) throw new Error("PROCESS_SNAPSHOT_INVALID");
  return rows;
}

/**
 * @param {number} pid
 * @param {{ snapshot?: () => Promise<ProcessEntry[]> }} [options]
 */
export async function processAncestors(
  pid,
  { snapshot = windowsProcessSnapshot } = {},
) {
  if (!isProcessId(pid))
    throw new Error("INVALID_PARENT_PID");
  const processes = indexProcessSnapshot(await snapshot());
  let child = processes.get(pid);
  if (!child) throw new Error("MCP_PARENT_PROCESS_NOT_ALIVE");
  const chain = [],
    seen = new Set();
  let current = pid;
  while (current > 0) {
    if (seen.has(current)) throw new Error("PROCESS_ANCESTRY_CYCLE");
    seen.add(current);
    chain.push(child);
    const parentId = child.ParentProcessId;
    if (parentId === 0) break;
    const parent = processes.get(parentId);
    if (!parent) return { chain, unverifiedParent: parentId };
    if (!child.CreatedUtc || !parent.CreatedUtc)
      throw new Error("PROCESS_CREATION_TIME_UNAVAILABLE");
    // Fixed-width UTC timestamps preserve WMI precision when compared as strings.
    // A newer process using this PID cannot be the original parent.
    if (parent.CreatedUtc > child.CreatedUtc)
      return { chain, unverifiedParent: parentId };
    child = parent;
    current = parentId;
  }
  return { chain, unverifiedParent: null };
}
