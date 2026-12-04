// Minimal non-MCP fallback for every CLI. Capability remains in inherited env, never prompt/argv.
import { randomUUID } from "node:crypto";
import { callEndpoint } from "../src/bridge/client.mjs";

const [to, body] = process.argv.slice(2);
const { AGENTSBRIDGE_URL: url, AGENTSBRIDGE_TOKEN: token } = process.env;
if (!url || !token)
  throw new Error("Run inside a managed AgentsBridge CLI session");
const result = await callEndpoint({ url, token }, "send", { to, body, id: randomUUID() });
console.log(JSON.stringify(result));
