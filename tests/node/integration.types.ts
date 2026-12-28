import { plan as codexPlan } from "../../integration/codex/install.mjs";
import { configSnapshot, installJsonMcp, jsonMcpPlan, meshConfig } from "../../integration/shared.mjs";

const snapshot = configSnapshot("config", { allowMissing: true });
const backup = (await snapshot.publish(snapshot.text, "fixture")).backup;
backup?.toLowerCase();
const plan = jsonMcpPlan("mcp.json", "cursor");
plan.summary.mesh.env.AGENTSBRIDGE_AGENT.toLowerCase();
plan.value.mcpServers.mesh.command.toLowerCase();
// @ts-expect-error A published plan cannot take a replacement payload.
plan.publish("different plan");
// @ts-expect-error An absent original has no backup.
backup.toLowerCase();
// @ts-expect-error Allowing a missing profile is a boolean decision.
configSnapshot("settings", { allowMissing: "false" });
// @ts-expect-error Configuration content must be serialized before publication.
snapshot.publish({ title: "invalid" }, "fixture");
// @ts-expect-error The selected command is an executable path.
jsonMcpPlan("profile", "kimi", ["command"]);
// @ts-expect-error Mesh profiles bind a worker, not a display-only role.
meshConfig("reviewer");

const codex = codexPlan("config.toml");
codex.summary.args.forEach((arg) => arg.toLowerCase());
// @ts-expect-error A new TOML file has no previous copy.
(await codex.publish()).backup.trim();
// @ts-expect-error The profile must be a filesystem path.
codexPlan({ path: "profile" });

const preview = await installJsonMcp("profile", "cursor", false);
preview.report.backup?.trim();
// @ts-expect-error Codex uses a TOML profile.
installJsonMcp("file", "codex", false);
// @ts-expect-error An option string cannot authorize a write.
installJsonMcp("file", "kimi", "--install");
// @ts-expect-error The JSON report never exposes preserved environment values.
preview.report.preserved_servers[0]?.env;
