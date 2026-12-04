import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataHome } from "../src/bridge/paths.mjs";
import { discover, projectRoot } from "../src/bridge/discover.mjs";
import { createAdapter } from "../src/bridge/adapters/index.mjs";
import { beginCliProbe } from "../src/bridge/probed.mjs";
import { createModelCatalog } from "../src/bridge/execution-options.mjs";
import { publishCliCapabilities } from "./publish-cli-capabilities.mjs";
import { cliProbeWorkspace as cwd } from "./cli-probe-paths.mjs";
const root = join(projectRoot, "outputs/model-options");
mkdirSync(root, { recursive: true });
mkdirSync(cwd, { recursive: true });
const specs = discover({ cwd }),
  results = [];
const modelCatalog = createModelCatalog();
for (const kind of ["codex", "cursor"]) {
  const result = { agent: kind, verified: false };
  let adapter;
  const bounded = async (text) => {
    let timer;
    try {
      return await Promise.race([
        adapter.send(text),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("PROBE_HARD_TIMEOUT_120S")),
            120000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const confirmFingerprint = beginCliProbe(kind, specs[kind]);
    const catalog = await modelCatalog.query({ to: kind, cwd, specs });
    const model =
      kind === "codex"
        ? catalog.models.find((m) => m.is_default)
        : catalog.models.find((m) => m.id === "grok-4.7");
    if (!model) throw Error("NO_LISTED_PROBE_MODEL");
    result.execution = {
      model: model.id,
      reasoning_effort: kind === "codex" ? model.default_effort : "low",
    };
    adapter = createAdapter(kind, { probe: true, specs, modelCatalog });
    await adapter.start({ cwd });
    await adapter.configure(result.execution);
    const first = await bounded(
      "Bounded AgentsBridge transport and model-selection probe only. Do not use tools, edit files, delegate, or contact anyone. Remember the exact code AB_CONFIG_7319 and reply only AB_CONFIG_7319.",
    );
    result.fresh = { session_id: first.session_id, text: first.text };
    if (!first.text.includes("AB_CONFIG_7319"))
      throw Error("UNEXPECTED_PROBE_REPLY");
    await adapter.destroy();
    adapter = createAdapter(kind, { probe: true, specs, modelCatalog });
    await adapter.start({ cwd, sessionId: first.session_id });
    await adapter.configure(result.execution);
    const resumed = await bounded(
      "Do not use tools or delegate. Reply only with the exact code I asked you to remember.",
    );
    result.resumed = { session_id: resumed.session_id, text: resumed.text };
    if (
      resumed.session_id !== first.session_id ||
      !resumed.text.includes("AB_CONFIG_7319")
    )
      throw Error("RESUME_OR_CONTEXT_MISMATCH");
    result.fingerprint = confirmFingerprint();
    result.probed_at = new Date().toISOString();
    result.verified = true;
  } catch (error) {
    result.error = error.message;
    process.exitCode = 1;
  } finally {
    try {
      await adapter?.destroy();
    } catch (error) {
      result.cleanup_error = error.message;
      result.verified = false;
      process.exitCode = 1;
    }
  }
  results.push(result);
  console.log(JSON.stringify(result));
  writeFileSync(
    join(root, "execution-live.json"),
    JSON.stringify(results, null, 2),
  );
  if (result.verified) {
    publishCliCapabilities(dataHome, {
      [kind]: {
        verified: true,
        fingerprint: result.fingerprint,
        probed_at: result.probed_at,
        execution_probe: "outputs/model-options/execution-live.json",
      },
    });
  }
}
