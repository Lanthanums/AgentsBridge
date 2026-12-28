import { freshSession, inspectMesh, parseSmokeMode } from "../../integration/mesh-smoke.mjs";
import type { SmokeRpc } from "../../integration/smoke-rpc.mjs";
import type { Rpc } from "../../src/bridge/process.mjs";

declare const direct: SmokeRpc;
declare const hosted: Rpc;
const requested = parseSmokeMode(process.argv.slice(2));
if (requested !== "help") {
  const { mode } = freshSession("cursor", requested);
  const { status } = await inspectMesh(direct, "cursor", {
    mode,
    onTools(names) {
      // @ts-expect-error Observers cannot own the discovered tools.
      names.push("mesh_create");
    },
  });
  status.mesh?.binding?.toLowerCase();
  status.mesh?.epoch?.toFixed();
  // @ts-expect-error No binding credential belongs in the public report.
  status.mesh?.token;
  // @ts-expect-error A reported epoch is a counter.
  status.mesh?.epoch?.trim();
}
const transport = await inspectMesh(hosted, "codex");
// @ts-expect-error Codex does not provide a CLI inventory.
transport.status;
// @ts-expect-error An unmanaged session cannot be selected until help is handled.
freshSession("dsh", requested);
// @ts-expect-error Kimi preserves the existing grant.
freshSession("kimi", "auto");
// @ts-expect-error Auto is resolved before the handshake.
inspectMesh(direct, "dsh", { mode: "auto" });
// @ts-expect-error A one-shot handshake needs a transport with confirmed cleanup.
inspectMesh({ notify: direct.notify, request: direct.request }, "kimi");
// @ts-expect-error This diagnostic script does not support every integration.
inspectMesh(hosted, "antigravity");
