import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { requireVerificationName } from "./verification-run.mjs";

/** @typedef {readonly import("../src/bridge/event-envelope.mjs").JournalEvent[]} FixtureEvents */

// The bundled sample publishes this content together with its two attachments.
/** @param {FixtureEvents} events */
export function fixtureEventLines(events) {
  return events.map(event => JSON.stringify(event)).join("\n") + "\n";
}

/**
 * @param {Pick<ReturnType<typeof import("./temporary-directory.mjs").createTemporaryDirectory>, "path" | "verify">} workspace
 * @param {FixtureEvents} events
 * @param {string} name
 */
export function writeFixtureEvents(workspace, events, name) {
  requireVerificationName(name);
  workspace.verify();
  const path = join(workspace.path, name);
  const content = fixtureEventLines(events);
  // The selected target supplies the events. Serialization can run its code.
  workspace.verify();
  writeFileSync(path, content, { flag: "wx" });
  return path;
}
