export const eventSchemaVersion = /** @type {const} */ (2);

/**
 * @param {{
 *   seq: number, id: string, time?: string, type: string,
 *   project_id?: string | null, task_id?: import("./json-object.mjs").JournalKey | null, agent?: string | null,
 *   data?: Record<string, unknown>,
 * } & ({collab_id: string, epoch: number} | {collab_id?: null, epoch?: number})} fields
 */
export function createEvent({
  seq,
  id,
  time = new Date().toISOString(),
  type,
  project_id = null,
  collab_id = null,
  epoch,
  task_id = null,
  agent = null,
  data = {},
}) {
  return {
    schema_version: eventSchemaVersion,
    seq,
    id,
    time,
    type,
    project_id,
    collab_id,
    epoch,
    task_id,
    agent,
    data,
  };
}

// Earlier recordings can omit metadata. Only a projector that recognizes
// the event can interpret its payload.
/** @typedef {ReturnType<typeof createEvent>} WrittenEvent */
/** @typedef {Partial<Pick<WrittenEvent, "id" | "epoch" | "task_id" | "agent">>} EventOptions */
/**
 * @typedef {Pick<WrittenEvent, "id" | "seq" | "time" | "type"> &
 *   Partial<Omit<WrittenEvent, "data" | "schema_version">> &
 *   {schema_version?: number, data?: unknown}} JournalEvent
 */

/**
 * @typedef {() => WrittenEvent} EventSnapshot
 * @typedef {EventOptions & {onCommit?(event: WrittenEvent, snapshot: EventSnapshot): void}} AppendOptions
 * @typedef {({id: string, epoch: number} | {id: null, epoch?: number}) &
 *   {project_id?: string | null} | null} EventOwner
 */
