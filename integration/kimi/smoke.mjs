import { isDirectRun } from '../../src/bridge/entrypoint.mjs';
import { SmokeRpc } from '../smoke-rpc.mjs';
import { projectRoot } from '../../src/bridge/discover.mjs';
import { pinnedNode } from '../shared.mjs';
import { inspectMesh, existingSessionEnvironment, printReport, reportFailure } from '../mesh-smoke.mjs';

if (isDirectRun(import.meta)) {
  let client;
  let env;
  try {
    env = existingSessionEnvironment('kimi');
    client = new SmokeRpc(pinnedNode, { cwd: projectRoot, env, strictJson: true });
    const { initialized, names, status } = await inspectMesh(client, 'kimi');

    printReport({
      ok: true,
      bridge_mode: 'scoped_existing_bridge',
      protocol_version: initialized.protocolVersion,
      server: initialized.serverInfo,
      tools: { count: names.length, names },
      mesh_status: { kimi_available: status.actorAvailable },
      model_inference_used: false,
    }, env.AGENTSBRIDGE_TOKEN);
  } catch (error) {
    reportFailure(error, client, env?.AGENTSBRIDGE_TOKEN, 'Kimi');
  }
}
