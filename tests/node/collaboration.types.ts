import { isContentIdentity } from "../../src/bridge/artifact-events.mjs";
import type { CollaborationStart, CreateRequest } from "../../src/bridge/collaboration-start.mjs";
import type { DesktopParams } from "../../src/desktop/renderer-api";
import type { WorkspaceCollaboration } from "../../src/projection";

declare const starts: CollaborationStart;
declare const desktop: DesktopParams["create"];
const request: CreateRequest = desktop;
const created: WorkspaceCollaboration = await starts.create(request);
await starts.create({
  cwd: created.cwd, goal: "Continue", upstream: created.id,
  budget_profile: "standard", execution: { dsh: { model: "selected" } },
});
// @ts-expect-error A workspace alone cannot start a round.
starts.create({ cwd: created.cwd });
// @ts-expect-error Project identity must survive a JSON round trip.
starts.create({ ...request, project_id: {} });
// @ts-expect-error An upstream id refers to a publication, not the handoff data itself.
starts.create({ ...request, upstream: created.handoff });
// @ts-expect-error Reading an inherited publication is asynchronous.
starts.create({ ...request, upstream: created.id }).epoch;
// @ts-expect-error A selection must be a list even for a single participant.
starts.create({ ...request, participants: "kimi" });
// @ts-expect-error A budget profile must belong to the canonical preset table.
starts.create({ ...request, budget_profile: "arbitrary" });
// @ts-expect-error Project lookup is private to creation and replay.
starts.projects().get(created.project_id);

declare const reference: import("../../src/projection").ContentReference;
// @ts-expect-error Old references can omit the digest.
reference.sha256.toLowerCase();
if (isContentIdentity(reference)) {
  reference.sha256.toLowerCase();
  reference.path.toLowerCase();
  // @ts-expect-error A recorded content identity is read-only.
  reference.path = "other";
}
