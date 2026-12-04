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

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { SmokeRpc } from '../smoke-rpc.mjs';
import { bridgeScript } from '../shared.mjs';

const ACTOR = 'dsh';
const NODE_COMMAND = process.execPath;
const ALL_TOOLS = [
  'mesh_create',
  'mesh_send',
  'mesh_check',
  'mesh_wait',
  'mesh_deliver',
  'mesh_progress',
  'mesh_decision',
  'mesh_complete',
  'mesh_review',
  'mesh_status',
];
// Scoped sessions intentionally hide mesh_create; unmanaged sessions expose it.
const SCOPED_TOOLS = ALL_TOOLS.filter((name) => name !== 'mesh_create');
const INIT_TIMEOUT_MS = 30000; // unmanaged mode may spend up to 15s starting the daemon
const LIST_TIMEOUT_MS = 10000;
const STATUS_TIMEOUT_MS = 15000;

const SECRET_ENV_KEYS = ['AGENTSBRIDGE_TOKEN'];
const SESSION_ENV_KEYS = ['AGENTSBRIDGE_URL', 'AGENTSBRIDGE_TOKEN', 'AGENTSBRIDGE_COLLAB_ID', 'AGENTSBRIDGE_EPOCH'];

const HELP = `AgentsBridge MCP smoke test for DSH

Usage:
  node smoke.mjs                    Auto: use the live bridge endpoint when
                                    endpoint.json is readable, else unmanaged.
  node smoke.mjs --mode scoped      Force the managed/scoped stdio path.
  node smoke.mjs --mode unmanaged   Force mcp.mjs ensureBridge().
  node smoke.mjs --help

Never prints the endpoint token, profile contents or model output.
`;

function usageError(message) {
  process.stderr.write(`error: ${message}\n\n${HELP}`);
  process.exitCode = 2;
}

function redact(value) {
  let text = String(value ?? '');
  for (const key of SECRET_ENV_KEYS) {
    const secret = process.env[key];
    if (secret && secret.length >= 8) text = text.split(secret).join('[redacted]');
  }
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  text = text.replace(/((?:token|secret|password)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[redacted]');
  return text;
}

function dataHome() {
  return process.env.AGENTSBRIDGE_HOME
    || join(process.env.LOCALAPPDATA || homedir(), 'AgentsBridge', 'mesh-v2');
}

function readEndpoint() {
  try {
    const value = JSON.parse(readFileSync(join(dataHome(), 'endpoint.json'), 'utf8'));
    if (typeof value?.url === 'string' && typeof value?.token === 'string') return value;
  } catch {
    // Missing/unreadable endpoint is not an error; unmanaged mode is the fallback.
  }
  return null;
}

function childEnvironment(mode, endpoint) {
  const env = { ...process.env };
  for (const key of SESSION_ENV_KEYS) delete env[key];
  delete env.AGENTSBRIDGE_AGENT;
  env.AGENTSBRIDGE_AGENT = ACTOR;
  if (mode === 'scoped') {
    env.AGENTSBRIDGE_URL = endpoint.url;
    env.AGENTSBRIDGE_TOKEN = endpoint.token;
  }
  return env;
}

function compactList(values) {
  return values.length ? values.join(', ') : '(none)';
}

function statusSummary(status) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) {
    throw new Error('mesh_status returned a non-object payload');
  }
  const entries = Object.entries(status).filter(([, value]) => value && typeof value === 'object');
  const available = entries.filter(([, value]) => value.available === true).map(([name]) => name);
  return {
    registered: entries.map(([name]) => name),
    available,
    dshAvailable: status.dsh?.available === true,
  };
}

function printFailure(error, client) {
  process.stdout.write('\nRESULT: FAIL\n');
  process.stdout.write(`error: ${redact(error?.message ?? error)}\n`);
  if (client?.stderr?.length) {
    process.stdout.write('server stderr (tail):\n');
    const tail = client.stderr.slice(-20).join('\n').trim();
    process.stdout.write(`${redact(tail)}\n`);
  }
  process.stdout.write(
    'degradation: MCP is optional. The DSH CLI session, native tools, task replies, commands and the bridge event stream keep working without mesh tools. The failed request is not retried and is not counted as a delivered message or artifact.\n',
  );
}

async function main() {
  let requestedMode = 'auto';
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(HELP);
      return;
    }
    if (arg === '--mode') requestedMode = process.argv[++i];
    else if (arg.startsWith('--mode=')) requestedMode = arg.slice('--mode='.length);
    else {
      usageError(`unknown argument: ${arg}`);
      return;
    }
  }
  if (!['auto', 'scoped', 'unmanaged'].includes(requestedMode)) {
    usageError(`invalid --mode: ${requestedMode}`);
    return;
  }

  const endpoint = readEndpoint();
  const mode = requestedMode === 'auto' ? (endpoint ? 'scoped' : 'unmanaged') : requestedMode;
  if (mode === 'scoped' && !endpoint) {
    usageError('scoped mode needs a readable endpoint.json (set AGENTSBRIDGE_HOME or pass --mode unmanaged)');
    return;
  }

  const started = Date.now();
  process.stdout.write('AgentsBridge MCP smoke test (agent: dsh)\n');
  process.stdout.write(`command: ${NODE_COMMAND}\n`);
  process.stdout.write(`server: ${bridgeScript}\n`);
  process.stdout.write(`mode: ${mode}${mode === 'scoped' ? ' (live bridge endpoint; token not printed)' : ' (mcp.mjs ensureBridge)'}\n`);
  process.stdout.write('env: AGENTSBRIDGE_AGENT=dsh; session-scoped AGENTSBRIDGE_* removed\n');

  if (!existsSync(NODE_COMMAND)) throw new Error(`pinned Node executable not found: ${NODE_COMMAND}`);
  if (!existsSync(bridgeScript)) throw new Error(`MCP server script not found: ${bridgeScript}`);

  const client = new SmokeRpc(NODE_COMMAND, { env: childEnvironment(mode, endpoint) });

  let stage = 'initialize';
  try {
    const init = await client.request(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'agentsbridge-dsh-smoke', version: '1.0.0' },
      },
      INIT_TIMEOUT_MS,
    );
    if (!init?.protocolVersion) throw new Error('initialize reply has no protocolVersion');
    const serverName = init?.serverInfo?.name ?? '(unnamed)';
    const serverVersion = init?.serverInfo?.version ?? '(unknown)';
    if (serverName !== 'agentsbridge-mesh') {
      throw new Error(`unexpected MCP serverInfo.name: ${serverName}`);
    }
    process.stdout.write(`initialize: ok protocolVersion=${init.protocolVersion} server=${serverName} ${serverVersion}\n`);
    await client.notify('notifications/initialized', {});

    stage = 'tools/list';
    const listed = await client.request('tools/list', {}, LIST_TIMEOUT_MS);
    const tools = Array.isArray(listed?.tools) ? listed.tools.map((tool) => tool.name) : [];
    // A smoke launched inside a managed CLI remains process-scoped even when
    // custom inherited variables were removed by the SDK.
    const expected = mode === 'scoped' || !tools.includes('mesh_create') ? SCOPED_TOOLS : ALL_TOOLS;
    const missing = expected.filter((name) => !tools.includes(name));
    const extra = tools.filter((name) => !expected.includes(name));
    if (missing.length > 0) throw new Error(`tools/list is missing: ${missing.join(', ')}`);
    process.stdout.write(`tools/list: ok ${tools.length} tools\n`);
    process.stdout.write(`  ${compactList(tools)}\n`);
    if (extra.length > 0) {
      // The shared server may add contract tools after this installer is written;
      // report them instead of failing a harness install on an additive change.
      process.stdout.write(`  note: additional server tools not in this smoke's v2 list: ${extra.join(', ')}\n`);
    }

    stage = 'mesh_status';
    const called = await client.request(
      'tools/call',
      { name: 'mesh_status', arguments: {} },
      STATUS_TIMEOUT_MS,
    );
    if (called?.isError) {
      throw new Error(`mesh_status returned isError: ${called?.content?.[0]?.text ?? '(no text)'}`);
    }
    const text = called?.content?.find?.((block) => block?.type === 'text')?.text;
    if (typeof text !== 'string') throw new Error('mesh_status returned no text content');
    const status = JSON.parse(text);
    if (mode !== 'scoped' && !tools.includes('mesh_create') && status.mesh?.binding !== 'process')
      throw new Error('Missing mesh_create without verified process binding');
    const summary = statusSummary(status);
    process.stdout.write(`mesh_status: ok registered=${compactList(summary.registered)}\n`);
    process.stdout.write(`  available=${compactList(summary.available)}\n`);
    if (!summary.dshAvailable) {
      process.stdout.write('  note: bridge discovery did not mark the dsh CLI available; MCP transport itself is healthy.\n');
    }

    process.stdout.write(`\nRESULT: PASS (${Date.now() - started}ms)\n`);
    process.exitCode = 0;
  } catch (error) {
    printFailure(new Error(`[${stage}] ${error.message}`), client);
    process.exitCode = 1;
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch((error) => {
  printFailure(error, null);
  process.exitCode = 1;
});
