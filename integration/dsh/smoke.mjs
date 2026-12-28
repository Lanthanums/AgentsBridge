#!/usr/bin/env node
// Live stdio smoke test for the AgentsBridge v2 MCP server as DSH will run it.
//
// Starts the exact command/args/env the installer writes, then performs a real
// MCP handshake: initialize -> tools/list -> tools/call mesh_status.
// No model inference and no collaboration task capability are used.
// Scoped mode reads the live endpoint and passes it only through the child
// environment; unmanaged mode removes session scoped AGENTSBRIDGE_* so the
// server takes mcp.mjs's ensureBridge() path like an unmounted desktop session.
//
// A failure prints the original error text plus the documented degradation:
// the DSH CLI, task replies, commands, native tools and the bridge event stream
// keep working without MCP; nothing is retried or reported as delivered.

import { isDirectRun } from '../../src/bridge/entrypoint.mjs';
import { existsSync } from 'node:fs';
import { freshSession, inspectMesh, parseSmokeMode, outputFilter } from '../mesh-smoke.mjs';
import { SmokeRpc } from '../smoke-rpc.mjs';
import { mcpScript } from '../../src/bridge/discover.mjs';
import { pinnedNode } from '../shared.mjs';

const ACTOR = 'dsh';
const HELP = `AgentsBridge MCP smoke test for DSH

Usage:
  node smoke.mjs                    Auto: use the live bridge endpoint when
                                    endpoint.json is readable, else unmanaged.
  node smoke.mjs --mode scoped      Force the managed/scoped stdio path.
  node smoke.mjs --mode unmanaged   Force mcp.mjs ensureBridge().
  node smoke.mjs --help

Never prints the endpoint token, profile contents or model output.
`;

/** @param {string} message */
function usageError(message) {
  process.stderr.write(`error: ${message}\n\n${HELP}`);
  process.exitCode = 2;
}

/** @param {readonly string[]} values */
function compactList(values) {
  return values.length ? values.join(', ') : '(none)';
}

/** @param {unknown} error @param {SmokeRpc | null} client @param {string} [token] */
function printFailure(error, client, token) {
  const redact = outputFilter(token);
  process.stdout.write('\nRESULT: FAIL\n');
  process.stdout.write(`error: ${redact(error)}\n`);
  const stderr = client?.stderr;
  if (stderr?.length) {
    process.stdout.write('server stderr (tail):\n');
    const tail = stderr.slice(-20).join('\n').trim();
    process.stdout.write(`${redact(tail)}\n`);
  }
  process.stdout.write(
    'degradation: MCP is optional. The DSH CLI session, native tools, task replies, commands and the bridge event stream keep working without mesh tools. The failed request is not retried and is not counted as a delivered message or artifact.\n',
  );
}

async function main() {
  let session;
  try {
    const requestedMode = parseSmokeMode(process.argv.slice(2));
    if (requestedMode === 'help') {
      process.stdout.write(HELP);
      return;
    }
    session = freshSession(ACTOR, requestedMode);
  } catch (error) {
    usageError(outputFilter()(error));
    return;
  }
  const { mode, env, token } = session;
  const started = performance.now();
  process.stdout.write('AgentsBridge MCP smoke test (agent: dsh)\n');
  process.stdout.write(`command: ${pinnedNode}\n`);
  process.stdout.write(`server: ${mcpScript}\n`);
  process.stdout.write(`mode: ${mode}${mode === 'scoped' ? ' (live bridge endpoint; token not printed)' : ' (mcp.mjs ensureBridge)'}\n`);
  process.stdout.write('env: AGENTSBRIDGE_AGENT=dsh; session-scoped AGENTSBRIDGE_* removed\n');

  if (!existsSync(pinnedNode)) throw new Error(`pinned Node executable not found: ${pinnedNode}`);
  if (!existsSync(mcpScript)) throw new Error(`MCP server script not found: ${mcpScript}`);

  const client = new SmokeRpc(pinnedNode, { env });

  try {
    const { status } = await inspectMesh(client, ACTOR, {
      mode,
      onInitialized({ protocolVersion, serverInfo }) {
        const redact = outputFilter(token);
        console.log(redact('initialize: ok protocolVersion=' + protocolVersion +
          ' server=' + serverInfo?.name + ' ' + (serverInfo?.version ?? '(unknown)')));
      },
      onTools(names, extra) {
        const redact = outputFilter(token);
        console.log('tools/list: ok ' + names.length + ' tools');
        console.log('  ' + compactList(names.map(redact)));
        if (extra.length)
          console.log("  note: additional server tools not in this smoke's v2 list: " + compactList(extra.map(redact)));
      },
    });
    const redact = outputFilter(token);
    process.stdout.write(`mesh_status: ok registered=${compactList(status.registered.map(redact))}\n`);
    process.stdout.write(`  available=${compactList(status.available.map(redact))}\n`);
    if (!status.actorAvailable) {
      process.stdout.write('  note: bridge discovery did not mark the dsh CLI available; MCP transport itself is healthy.\n');
    }

    process.stdout.write(`\nRESULT: PASS (${Math.round(performance.now() - started)}ms)\n`);
    process.exitCode = 0;
  } catch (error) {
    printFailure(error, client, token);
    process.exitCode = 1;
  }
}

if (isDirectRun(import.meta)) main().catch((error) => {
  printFailure(error, null);
  process.exitCode = 1;
});
