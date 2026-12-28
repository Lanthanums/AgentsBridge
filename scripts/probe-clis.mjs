import { cliKinds, projectRoot } from "../src/bridge/discover.mjs";
import { verificationOptions } from "./verification-options.mjs";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { createVerificationWriter, saveProbeEvidence, verificationError, withProbeOutput } from "./verification-run.mjs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { observeSafely, withSyncCleanup } from "../src/bridge/system-errors.mjs";
import { oneShotReply, runOneShot } from "./cli-probe-process.mjs";
import { oneShotArgs, oneShotUnavailable } from "./cli-probe-arguments.mjs";
import {
  cliProbeOutput as dir, createProbeDiscovery, probeEventName,
  withProbeRecord,
} from "./cli-probe-run.mjs";

/**
 * @typedef {import("./cli-probe-run.mjs").ProbeKind} ProbeKind
 * @typedef {Exclude<import("./cli-probe-run.mjs").ProbeLabel, "adapter" | "protocol">} Label
 */

/**
 * @param {import("./verification-run.mjs").VerificationWriter} writer
 * @param {import("./verification-options.mjs").Selection<ProbeKind>} options
 */
async function probeClis(writer, { selected, live }) {
  /** @param {{kind?: ProbeKind, label?: Label, error?: string, cleanup_error?: string}} [failure] */
  function writeRunReport(failure) {
    return writer.publish({ at: new Date().toISOString(), live, selected, failure });
  }

  /**
   * @param {ProbeKind} kind @param {import("../src/bridge/discover.mjs").LaunchSpec} spec
   * @param {Label} label @param {readonly string[]} args
   */
  async function run(kind, spec, label, args, timeout = 45000) {
    assertCurrent();
    return withProbeRecord(kind, label, async (record) => {
      // Opening the individual record also touches disk. Recheck the run
      // before starting the next CLI, which may spend a live request.
      assertCurrent();
      let attempt;
      try {
        attempt = await runOneShot(spec, args, { cwd, timeout });
      } catch (failure) {
        const result = { kind, label, error: verificationError(failure) };
        // Either copy may still be writable. Neither can replace the launch failure.
        observeSafely(() => record.finish({ ...result, args }));
        observeSafely(() => writeRunReport(result));
        throw failure;
      }
      const { code, error, cleanupFailure, duration_ms, events, stderr } = attempt;
      const cleanup_error = cleanupFailure?.message;
      const status = { kind, label, code, error, cleanup_error, duration_ms };
      const result = { ...status, args, events, stderr };
      const frames = events.filter(({ event }) => event).map(({ event }) => event);
      // A failed teardown ends the run even when its individual record
      // could not be published. Try the aggregate without masking that fault.
      withSyncCleanup(() => {
        record.finish(result, frames);
        const types = new Set(frames.map(probeEventName).filter(Boolean));
        console.log(JSON.stringify({ ...status, types: [...types] }));
      }, () => {
        if (cleanupFailure)
          saveProbeEvidence(() => writeRunReport({ kind, label, error, cleanup_error }), error, cleanup_error);
      });
      if (cleanupFailure) throw cleanupFailure;
      return result;
    });
  }

  const discover = createProbeDiscovery();
  const { specs, cwd, assertCurrent } = discover(writeRunReport({ error: "PROBE_INCOMPLETE" }));
  createVerificationWriter(join(dir, "discovery.json"), assertCurrent).publish(specs);
  for (const kind of selected) {
    const check = createVerificationWriter(join(dir, kind + "-resume-check.json"), assertCurrent);
    const reason = oneShotUnavailable(kind);
    if (live) check.publish({
      match: false, contextPreserved: false, ...(reason && { status: "unavailable", reason }),
    }, { compact: true });
    const spec = specs[kind];
    if (!spec.available) {
      console.log(JSON.stringify({ kind, status: "not_installed" }));
      continue;
    }
    await run(kind, spec, "version", ["--version"], 15000);
    await run(
      kind, spec, "help",
      kind === "dsh" ? ["headless", "--help"] : ["--help"],
      20000,
    );
    if (!live) continue;
    if (reason) {
      console.log(JSON.stringify({ kind, status: "unavailable", reason }));
      continue;
    }
    const prompt =
      "This is a bounded CLI capability probe. Do not delegate or use MCP. Remember code MESH_7319. Reply with exactly MESH_7319.";
    const first = await run(kind, spec, "fresh", oneShotArgs(kind, prompt), 120000);
    // Claude's diagnostic print profile has no configured session argument.
    // Repeating it would spend two fresh requests and measure no resume.
    if (kind === "claude") {
      console.log(JSON.stringify({ kind, status: "resume_unsupported" }));
      continue;
    }
    const { sessionId: id } = oneShotReply(kind, first);
    if (id) {
      const resumed = await run(
        kind, spec, "resume",
        oneShotArgs(kind,
          "Do not delegate. What code did I ask you to remember? Reply only with that code.",
          { sessionId: id },
        ),
        120000,
      );
      const { sessionId: returned, text } = oneShotReply(kind, resumed);
      const match = returned === id;
      check.publish({
        expected: id,
        returned,
        match,
        contextPreserved: match && text?.trim() === "MESH_7319",
      });
    }
    await run(
      kind, spec, "invalid-resume",
      oneShotArgs(kind, "Reply only BAD_RESUME_PROBE. Do not use tools.", { sessionId: randomUUID() }),
    );
  }
  assertCurrent();
  writeRunReport();
}

if (isDirectRun(import.meta)) {
  const options = verificationOptions({ allowed: cliKinds, allowLive: true });
  await withProbeOutput(projectRoot, join(dir, "probe-run.json"), writer => probeClis(writer, options));
}
