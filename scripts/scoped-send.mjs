// Minimal non-MCP fallback for every CLI. Capability remains in inherited env, never prompt/argv.
import { randomUUID } from "node:crypto";
import { callEndpoint, inheritedEndpoint } from "../src/bridge/client.mjs";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";

if (isDirectRun(import.meta)) {
  const grant = inheritedEndpoint();
  if (!grant)
    throw new Error("Run inside a managed AgentsBridge CLI session");
  // Preserve the body verbatim, including leading dashes. Never send
  // only the first word when a caller forgets to quote a message.
  const [to, body, ...extra] = process.argv.slice(2);
  if (extra.length || !to?.trim() || to.startsWith("-") || body === undefined)
    throw new Error("INVALID_SEND_ARGUMENTS: expected a recipient and one quoted message");
  const result = await callEndpoint(grant, "send", { to, body, id: randomUUID() });
  console.log(JSON.stringify(result));
}
