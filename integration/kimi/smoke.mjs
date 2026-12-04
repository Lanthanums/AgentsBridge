import { SmokeRpc } from '../smoke-rpc.mjs';
import { projectRoot } from '../shared.mjs';
import { endpoint } from '../../src/bridge/client.mjs';

const node = process.execPath;
const env = { ...process.env, AGENTSBRIDGE_AGENT: 'kimi' };
if (!env.AGENTSBRIDGE_URL || !env.AGENTSBRIDGE_TOKEN) {
  try {
    const current = endpoint();
    env.AGENTSBRIDGE_URL = current.url;
    env.AGENTSBRIDGE_TOKEN = current.token;
  } catch (error) {
    console.error(error);
    console.error('降级行为：MCP 连接或请求失败不会阻断 Kimi CLI、JSONL CLI 观察或原生事件流；任务回复仍经 adapter 到达，产物声明与 review 可改用本地应用/API。失败请求不会被静默重试或视为成功交付。');
    process.exit(1);
  }
}

const client = new SmokeRpc(node, { cwd: projectRoot, env, strictJson: true });

function toolText(result) {
  if (result?.isError) throw new Error(result.content?.map(item => item.text || '').join('\n') || 'mesh_status failed.');
  const text = result?.content?.find(item => item.type === 'text')?.text;
  if (!text) throw new Error('mesh_status returned no text content.');
  return text;
}

try {
  const initialized = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'agentsbridge-kimi-smoke', version: '1.0.0' },
  });
  await client.notify("notifications/initialized");
  const listed = await client.request('tools/list');
  const status = await client.request('tools/call', { name: 'mesh_status', arguments: {} });
  const capabilities = JSON.parse(toolText(status));
  const names = listed?.tools?.map(tool => tool.name) || [];
  const required = [
    'mesh_send', 'mesh_check', 'mesh_wait', 'mesh_deliver',
    'mesh_progress', 'mesh_decision', 'mesh_complete', 'mesh_status',
  ];
  const missing = required.filter(name => !names.includes(name));
  if (initialized?.serverInfo?.name !== 'agentsbridge-mesh') throw new Error('Unexpected MCP server identity.');
  if (missing.length) throw new Error(`Missing contract tools: ${missing.join(', ')}`);
  if (names.includes('mesh_create')) throw new Error('Scoped MCP unexpectedly exposed mesh_create.');
  if (!capabilities?.kimi || typeof capabilities.kimi.available !== 'boolean') {
    throw new Error('mesh_status did not return Kimi CLI availability.');
  }

  console.log(JSON.stringify({
    ok: true,
    bridge_mode: 'scoped_existing_bridge',
    protocol_version: initialized.protocolVersion,
    server: initialized.serverInfo,
    tools: { count: names.length, names },
    mesh_status: { kimi_available: capabilities.kimi.available },
    model_inference_used: false,
  }, null, 2));
} catch (error) {
  console.error(error);
  if (client.stderr.length) console.error(client.stderr.join('\n').trimEnd());
  console.error('降级行为：MCP 连接或请求失败不会阻断 Kimi CLI、JSONL CLI 观察或原生事件流；任务回复仍经 adapter 到达，产物声明与 review 可改用本地应用/API。失败请求不会被静默重试或视为成功交付。');
  process.exitCode = 1;
} finally {
  await client.close();
}
