import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { bridgeScript, jsonMcpPlan } from '../shared.mjs';

const actor = 'kimi';
const requiredNode = process.execPath;
const install = process.argv.slice(2).includes('--install');
const unknownArgs = process.argv.slice(2).filter(arg => arg !== '--install');
const configRoot = process.env.KIMI_CODE_HOME
  ? resolve(process.env.KIMI_CODE_HOME)
  : join(homedir(), '.kimi-code');
const configPath = join(configRoot, 'mcp.json');

try {
  if (unknownArgs.length) throw new Error(`Unknown argument: ${unknownArgs[0]}; use --install or omit arguments for dry-run.`);
  if (!existsSync(requiredNode)) throw new Error(`Required Node executable not found: ${requiredNode}`);
  if (!existsSync(bridgeScript)) throw new Error(`AgentsBridge MCP entrypoint not found: ${bridgeScript}`);

  const plan = jsonMcpPlan(configPath, actor, requiredNode);
  const { changed } = plan;
  const summary = {
    mode: install ? 'install' : 'dry-run',
    result: changed ? (install ? 'installed' : 'would_install') : 'unchanged',
    config_path: configPath,
    owning_config_source: process.env.KIMI_CODE_HOME ? 'KIMI_CODE_HOME' : 'default_user_home',
    changed,
    mesh: plan.summary.mesh,
    removed_servers: plan.summary.removed_servers,
    preserved_servers: plan.summary.preserved_servers,
    backup: null,
    would_backup: changed && plan.existed,
  };

  if (install && changed) {
    summary.backup = (await plan.publish()).backup;
  }
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  console.error(`KIMI_MCP_INSTALL_FAILED: ${error.message}`);
  process.exitCode = 1;
}
