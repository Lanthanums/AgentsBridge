import { randomUUID } from "node:crypto";
import { isContentPath } from "./artifact-events.mjs";
import { contentSha256 } from "./content-digest.mjs";
import { errorCode } from "./system-errors.mjs";
import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { containsPath } from "./path-containment.mjs";
import { artifactFileAtRevision, readArtifactFile, readHandoffFile, verifyArtifactFile } from "./artifact-files.mjs";

/**
 * @typedef {import("./artifact-files.mjs").FileRevision} FileRevision
 * @typedef {import("../projection").ContentIdentity} ContentIdentity
 * @typedef {import("../projection").ProjectedCollaboration} Collaboration
 * @typedef {{revision: FileRevision | null, sha256?: string}} FileObservation
 */

/**
 * @param {string} path
 * @param {AbortSignal} signal
 * @returns {Promise<FileObservation>}
 */
async function observeArtifactFile(path, signal) {
  const before = await stat(path, { bigint: true }).catch(() => null);
  /** @type {FileRevision | undefined} */
  let opened;
  try {
    return await readArtifactFile(path, { signal, assertOpened: (revision) => { opened = revision; } });
  } catch {
    signal.throwIfAborted();
    return { revision: opened ?? before };
  }
}

/** @param {string} path @param {FileRevision | null} revision */
function observationMatches(path, revision) {
  try {
    if (revision) return artifactFileAtRevision(path, revision);
    statSync(path);
    return false;
  } catch {
    return !revision;
  }
}

/** @param {string} path @param {unknown} error */
function unavailableArtifact(path, error) {
  return new Error(`ARTIFACT_UNAVAILABLE: ${path} (${errorCode(error)})`, { cause: error });
}

/**
 * @param {string} path
 * @param {boolean | (() => boolean) | null} matches
 * @returns {asserts matches}
 */
function assertArtifactMatch(path, matches) {
  if (!matches) throw new Error(`ARTIFACT_CHANGED: ${path}; deliver the updated version first`);
}

/** @param {{home: string, writeJson(path: string, data: unknown): string}} journal */
export function createDeliverables(journal) {
  /** @param {string} collaborationId @param {string} name @param {unknown} data */
  function write(collaborationId, name, data) {
    if (!collaborationId || /[\\/:\0]|[. ]$/.test(collaborationId)) throw new Error("INVALID_COLLABORATION_DIRECTORY");
    const root = join(journal.home, "collaborations");
    const directory = join(root, collaborationId);
    for (const part of [root, directory]) {
      mkdirSync(part, { recursive: true });
      if (lstatSync(part).isSymbolicLink()) throw new Error("INVALID_COLLABORATION_DIRECTORY");
    }
    const path = join(directory, name);
    return { path, content: journal.writeJson(path, data) };
  }

  return {
    /**
     * @param {string} workspace
     * @param {string} path
     * @param {{summary: string, shared: boolean, signal?: AbortSignal}} options
     */
    async capture(workspace, path, { summary, shared, signal }) {
      if (!isContentPath(path)) throw new Error("INVALID_ARTIFACT_PATH");
      if (typeof summary !== "string") throw new Error("INVALID_ARTIFACT_SUMMARY");
      if (typeof shared !== "boolean") throw new Error("INVALID_ARTIFACT_SHARING");
      /** @param {string} candidate */
      const inWorkspace = (candidate) => {
        const canonical = realpathSync(candidate);
        if (!containsPath(workspace, canonical)) throw new Error("Artifact outside workspace");
        return canonical;
      };
      const canonical = inWorkspace(path);
      /** @param {FileRevision} revision */
      const assertCurrent = (revision) => {
        const current = inWorkspace(canonical);
        assertArtifactMatch(canonical, relative(canonical, current) === "" && artifactFileAtRevision(current, revision));
      };
      const { bytes, sha256, revision } = await readArtifactFile(canonical, { signal, assertOpened: assertCurrent });
      return {
        artifact: { path: canonical, sha256, bytes, summary: summary.slice(0, 500), shared },
        assertCurrent: () => assertCurrent(revision),
      };
    },

    /** @param {ContentIdentity} artifact @param {AbortSignal} signal */
    async verifyForReview(artifact, signal) {
      signal.throwIfAborted();
      if (!isContentPath(artifact.path)) throw new Error("INVALID_ARTIFACT_PATH");
      let stillMatches;
      try {
        stillMatches = await verifyArtifactFile(artifact, { signal });
      } catch (error) {
        signal.throwIfAborted();
        throw unavailableArtifact(artifact.path, error);
      }
      assertArtifactMatch(artifact.path, stillMatches);
      return () => {
        let matches;
        try {
          matches = stillMatches();
        } catch (error) {
          throw unavailableArtifact(artifact.path, error);
        }
        assertArtifactMatch(artifact.path, matches);
      };
    },

    /** @param {Pick<Collaboration, "id" | "artifacts">} collaboration */
    writeManifest(collaboration) {
      write(collaboration.id, "manifest.json", collaboration.artifacts);
    },

    /** @param {Collaboration} collaboration */
    writeHandoff(collaboration) {
      const { id, project_id, state, goal, decisions, artifacts } =
        collaboration;
      const tasks = Object.values(collaboration.tasks);
      const completed = tasks
        .filter((task) => task.state === "completed")
        .map((task) => task.summary);
      const { path, content } = write(id, `handoff-${randomUUID()}.json`, {
        schema_version: 1,
        collab_id: id,
        project_id,
        status: state,
        goal,
        completed,
        decisions,
        unfinished: tasks
          .filter((task) => task.state !== "completed")
          .map(({ to, body, state }) => ({ to, body, state })),
        artifacts,
        context_suggestions: [
          "Start fresh CLI sessions. Verify artifact hashes and actual side effects before continuing.",
          ...(state === "stopped"
            ? ["Prior work was cancelled, not accepted as complete."]
            : []),
        ],
        generated_at: new Date().toISOString(),
      });
      return {
        path,
        sha256: contentSha256(content),
        summary: completed.join("\n").slice(0, 500),
        status: state,
      };
    },

    /** @param {ContentIdentity} reference @param {AbortSignal} signal */
    async readHandoff({ path: handoffPath, sha256 }, signal) {
      signal.throwIfAborted();
      if (!isContentPath(handoffPath)) throw new Error("HANDOFF_HASH_MISMATCH");
      const { bytes, revision } = await readHandoffFile(handoffPath, signal);
      signal.throwIfAborted();
      if (contentSha256(bytes) !== sha256) throw new Error("HANDOFF_HASH_MISMATCH");
      // Preserve additional versioned fields. Only the artifact list is
      // interpreted here, and each distinct path is observed once.
      /** @type {{collab_id: string, artifacts: ContentIdentity[]}} */
      const handoff = JSON.parse(bytes.toString("utf8"));
      if (!Array.isArray(handoff?.artifacts)) throw new Error("INVALID_HANDOFF_ARTIFACTS");
      /** @type {Map<string, FileObservation>} */
      const observed = new Map();
      const artifacts = [];
      for (const artifact of handoff.artifacts) {
        const path = artifact?.path;
        let snapshot = observed.get(path);
        if (isContentPath(path) && !snapshot) {
          snapshot = await observeArtifactFile(path, signal);
          observed.set(path, snapshot);
        }
        const current = snapshot?.sha256;
        artifacts.push(current === undefined ? { ...artifact, current_status: "missing" } : {
          ...artifact,
          current_status: current === artifact.sha256 ? "unchanged" : "changed",
          current_sha256: current,
        });
      }
      return {
        handoff: { ...handoff, artifacts },
        assertCurrent() {
          if (!observationMatches(handoffPath, revision)) throw new Error("HANDOFF_HASH_MISMATCH");
          for (const [path, snapshot] of observed) assertArtifactMatch(path, observationMatches(path, snapshot.revision));
        },
      };
    },
  };
}
