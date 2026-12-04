import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { containsPath } from "./path-containment.mjs";
import { artifactFileAtRevision, readArtifactFile, verifyArtifactFile } from "./artifact-files.mjs";

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

async function readHandoffFile(path, signal) {
  const file = await open(path, "r");
  try {
    signal.throwIfAborted();
    const revision = await file.stat({ bigint: true });
    const bytes = await file.readFile({ signal });
    return { bytes, revision };
  } finally {
    await file.close();
  }
}

async function observeArtifactFile(path, signal) {
  const before = await stat(path, { bigint: true }).catch(() => null);
  let opened;
  try {
    return await readArtifactFile(path, { signal, assertOpened: (revision) => { opened = revision; } });
  } catch {
    signal.throwIfAborted();
    return { revision: opened ?? before };
  }
}

function observationMatches(path, revision) {
  try {
    if (revision) return artifactFileAtRevision(path, revision);
    statSync(path);
    return false;
  } catch {
    return !revision;
  }
}

function unavailableArtifact(path, error) {
  return new Error(`ARTIFACT_UNAVAILABLE: ${path} (${error.code})`);
}

function assertArtifactMatch(path, matches) {
  if (!matches) throw new Error(`ARTIFACT_CHANGED: ${path}; deliver the updated version first`);
}

export function createDeliverables(journal) {
  function write(collaborationId, name, data) {
    const directory = join(journal.home, "collaborations", collaborationId);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, name);
    return { path, content: journal.writeJson(path, data) };
  }

  return {
    async capture(workspace, path, { summary, shared, signal }) {
      const inWorkspace = (candidate) => {
        const canonical = realpathSync(candidate);
        if (!containsPath(workspace, canonical)) throw new Error("Artifact outside workspace");
        return canonical;
      };
      const canonical = inWorkspace(path);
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

    async verifyForReview(artifact, signal) {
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

    writeManifest(collaboration) {
      write(collaboration.id, "manifest.json", collaboration.artifacts);
    },

    writeHandoff(collaboration) {
      const { id, project_id, state, goal, decisions, artifacts } =
        collaboration;
      const tasks = Object.values(collaboration.tasks);
      const completed = tasks
        .filter((task) => task.state === "completed")
        .map((task) => task.summary);
      const { path, content } = write(id, "handoff.json", {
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
        sha256: sha256(content),
        summary: completed.join("\n").slice(0, 500),
        status: state,
      };
    },

    async readHandoff(reference, signal) {
      const { bytes, revision } = await readHandoffFile(reference.path, signal);
      signal.throwIfAborted();
      if (sha256(bytes) !== reference.sha256) throw new Error("HANDOFF_HASH_MISMATCH");
      const handoff = JSON.parse(bytes);
      if (!Array.isArray(handoff?.artifacts)) throw new Error("INVALID_HANDOFF_ARTIFACTS");
      const observed = new Map();
      const artifacts = [];
      for (const artifact of handoff.artifacts) {
        const path = artifact?.path;
        if (!observed.has(path)) observed.set(path, await observeArtifactFile(path, signal));
        const { sha256: current } = observed.get(path);
        artifacts.push(current === undefined ? { ...artifact, current_status: "missing" } : {
          ...artifact,
          current_status: current === artifact.sha256 ? "unchanged" : "changed",
          current_sha256: current,
        });
      }
      return {
        handoff: { ...handoff, artifacts },
        assertCurrent() {
          if (!observationMatches(reference.path, revision)) throw new Error("HANDOFF_HASH_MISMATCH");
          for (const [path, snapshot] of observed) assertArtifactMatch(path, observationMatches(path, snapshot.revision));
        },
      };
    },
  };
}
