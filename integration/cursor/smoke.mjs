import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { SmokeRpc } from '../smoke-rpc.mjs';
import { bridgeScript, projectRoot } from '../shared.mjs';
import { actor, requiredNode } from './install.mjs';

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
const SCOPED_TOOLS = ALL_TOOLS.filter(name => name !== 'mesh_create');
const SESSION_ENV_KEYS = ['AGENTSBRIDGE_URL', 'AGENTSBRIDGE_TOKEN', 'AGENTSBRIDGE_COLLAB_ID', 'AGENTSBRIDGE_EPOCH', 'AGENTSBRIDGE_AGENT'];
const DEGRADATION = '降级行为：MCP 连接或请求失败不会阻断 Cursor CLI、JSONL CLI 观察或原生事件流；任务回复仍经 adapter 到达，产物声明与 review 可改用本地应用/API。失败请求不会被静默重试或视为成功交付。';

const HELP = `AgentsBridge MCP smoke test for Cursor

Usage:
  node smoke.mjs                  Auto: scoped when endpoint.json is readable, else unmanaged.
  node smoke.mjs --mode scoped    Pass the live endpoint only to the MCP child.
  node smoke.mjs --mode unmanaged Force mcp.mjs ensureBridge(), matching Cursor CLI stdio.
  node smoke.mjs --help

Prints a redacted summary only. No model inference.
`;

let endpointSecret = null;

function redact(value) {
  let text = String(value ?? '');
  for (const secret of [process.env.AGENTSBRIDGE_TOKEN, endpointSecret]) {
    if (secret && secret.length >= 8) text = text.split(secret).join('[redacted]');
  }
  text = text.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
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
    if (typeof value?.url === 'string' && typeof value?.token === 'string' && value.url && value.token) return value;
  } catch {
    // A missing endpoint selects unmanaged mode.
  }
  return null;
}

function childEnvironment(mode, endpoint) {
  const env = { ...process.env };
  for (const key of SESSION_ENV_KEYS) delete env[key];
  env.AGENTSBRIDGE_AGENT = actor;
  if (mode === 'scoped') {
    env.AGENTSBRIDGE_URL = endpoint.url;
    env.AGENTSBRIDGE_TOKEN = endpoint.token;
  }
  return env;
}

function statusSummary(status) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) throw new Error('mesh_status returned a non-object payload.');
  if (typeof status.cursor?.available !== 'boolean') throw new Error('mesh_status did not return Cursor CLI availability.');
  const entries = Object.entries(status).filter(([, value]) => value && typeof value === 'object' && typeof value.available === 'boolean');
  return {
    cursor_available: status.cursor.available,
    registered: entries.map(([name]) => name),
    available: entries.filter(([, value]) => value.available === true).map(([name]) => name),
  };
}

function printFailure(error, client) {
  console.error(redact(error?.stack || error?.message || error));
  if (client?.stderr?.length) console.error(redact(client.stderr.slice(-20).join('\n').trim()));
  console.error(DEGRADATION);
}

function parseMode(argv) {
  let mode = 'auto';
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--mode') mode = argv[++i];
    else if (arg.startsWith('--mode=')) mode = arg.slice('--mode='.length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!['auto', 'scoped', 'unmanaged'].includes(mode)) throw new Error(`Invalid --mode: ${mode}`);
  return { help: false, mode };
}

async function main() {
  const args = parseMode(process.argv);
  if (args.help) {
    console.log(HELP);
    return;
  }
  if (!existsSync(requiredNode)) throw new Error(`Required Node executable not found: ${requiredNode}`);
  if (!existsSync(bridgeScript)) throw new Error(`AgentsBridge MCP entrypoint not found: ${bridgeScript}`);

  const endpoint = readEndpoint();
  const mode = args.mode === 'auto' ? (endpoint ? 'scoped' : 'unmanaged') : args.mode;
  if (mode === 'scoped' && !endpoint) throw new Error('Scoped mode needs a readable endpoint.json.');
  if (endpoint) endpointSecret = endpoint.token;

  const client = new SmokeRpc(requiredNode, {
    cwd: projectRoot,
    env: childEnvironment(mode, endpoint),
    strictJson: true,
    stderrLimit: 4000,
  });
  let stage = 'initialize';
  try {
    const initialized = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'agentsbridge-cursor-smoke', version: '1.0.0' },
    }, 30000);
    if (initialized?.serverInfo?.name !== 'agentsbridge-mesh') {
      throw new Error(`Unexpected MCP server identity: ${initialized?.serverInfo?.name || '(missing)'}`);
    }
    await client.notify('notifications/initialized', {});

    stage = 'tools/list';
    const listed = await client.request('tools/list', {}, 10000);
    const names = Array.isArray(listed?.tools) ? listed.tools.map(tool => tool.name) : [];
    const actualScoped = mode === 'scoped' || !names.includes('mesh_create');
    const expected = actualScoped ? SCOPED_TOOLS : ALL_TOOLS;
    const missing = expected.filter(name => !names.includes(name));
    const extra = names.filter(name => !expected.includes(name));
    if (missing.length) throw new Error(`Missing contract tools: ${missing.join(', ')}`);
    if (mode === 'scoped' && names.includes('mesh_create')) throw new Error('Scoped MCP unexpectedly exposed mesh_create.');

    stage = 'mesh_status';
    const called = await client.request('tools/call', { name: 'mesh_status', arguments: {} }, 15000);
    if (called?.isError) throw new Error(called.content?.map(item => item.text || '').join('\n') || 'mesh_status failed.');
    const text = called?.content?.find(item => item.type === 'text')?.text;
    if (typeof text !== 'string') throw new Error('mesh_status returned no text content.');
    const rawStatus = JSON.parse(text);
    if (mode === 'unmanaged' && actualScoped && rawStatus.mesh?.binding !== 'process') throw new Error('Filtered MCP did not prove process-based scope binding.');
    const meshStatus = {...statusSummary(rawStatus),binding:rawStatus.mesh||null};

    console.log(JSON.stringify({
      ok: true,
      mode,
      bridge_mode: rawStatus.mesh?.binding === 'process' ? 'process_bound' : mode === 'scoped' ? 'scoped_existing_bridge' : 'unmanaged_ensure_bridge',
      protocol_version: initialized.protocolVersion,
      server: { name: initialized.serverInfo.name, version: initialized.serverInfo.version },
      tools: { count: names.length, names, extra },
      mesh_status: meshStatus,
      model_inference_used: false,
    }, null, 2));
  } catch (error) {
    printFailure(new Error(`[${stage}] ${error.message}`), client);
    process.exitCode = 1;
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch(error => {
  printFailure(error, null);
  process.exitCode = 1;
});
