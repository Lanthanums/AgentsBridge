import { isDirectRun } from '../../src/bridge/entrypoint.mjs';
import { existsSync } from 'node:fs';
import { freshSession, inspectMesh, parseSmokeMode, printReport, reportFailure } from '../mesh-smoke.mjs';
import { SmokeRpc } from '../smoke-rpc.mjs';
import { mcpScript, projectRoot } from '../../src/bridge/discover.mjs';
import { pinnedNode } from '../shared.mjs';

const actor = 'cursor';

const HELP = `AgentsBridge MCP smoke test for Cursor

Usage:
  node smoke.mjs                  Auto: scoped when endpoint.json is readable, else unmanaged.
  node smoke.mjs --mode scoped    Pass the live endpoint only to the MCP child.
  node smoke.mjs --mode unmanaged Force mcp.mjs ensureBridge(), matching Cursor CLI stdio.
  node smoke.mjs --help

Prints a redacted summary only. No model inference.
`;

async function main() {
  const requestedMode = parseSmokeMode(process.argv.slice(2));
  if (requestedMode === 'help') {
    console.log(HELP);
    return;
  }
  if (!existsSync(pinnedNode)) throw new Error(`Required Node executable not found: ${pinnedNode}`);
  if (!existsSync(mcpScript)) throw new Error(`AgentsBridge MCP entrypoint not found: ${mcpScript}`);

  const { mode, env, token } = freshSession(actor, requestedMode);
  const client = new SmokeRpc(pinnedNode, {
    cwd: projectRoot,
    env,
    strictJson: true,
    stderrLimit: 4000,
  });
  try {
    const { initialized, names, extra, status } = await inspectMesh(client, actor, { mode });

    printReport({
      ok: true,
      mode,
      bridge_mode: status.mesh?.binding === 'process' ? 'process_bound' : mode === 'scoped' ? 'scoped_existing_bridge' : 'unmanaged_ensure_bridge',
      protocol_version: initialized.protocolVersion,
      server: initialized.serverInfo,
      tools: { count: names.length, names, extra },
      mesh_status: {
        cursor_available: status.actorAvailable,
        registered: status.registered,
        available: status.available,
        binding: status.mesh,
      },
      model_inference_used: false,
    }, token);
  } catch (error) {
    reportFailure(error, client, token, 'Cursor');
  }
}

if (isDirectRun(import.meta)) main().catch(error => reportFailure(error, null, undefined, 'Cursor'));
