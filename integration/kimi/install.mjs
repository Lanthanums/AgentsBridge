import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDirectRun } from '../../src/bridge/entrypoint.mjs';
import { errorMessage } from '../../src/bridge/system-errors.mjs';
import { installationRequested, installJsonMcp } from '../shared.mjs';

async function main() {
  const configRoot = process.env.KIMI_CODE_HOME
    ? resolve(process.env.KIMI_CODE_HOME)
    : join(homedir(), '.kimi-code');
  const configPath = join(configRoot, 'mcp.json');

  try {
    const install = installationRequested(process.argv.slice(2));
    const { report } = await installJsonMcp(configPath, 'kimi', install);
    console.log(JSON.stringify({
      ...report,
      owning_config_source: process.env.KIMI_CODE_HOME ? 'KIMI_CODE_HOME' : 'default_user_home',
    }, null, 2));
  } catch (error) {
    console.error(`KIMI_MCP_INSTALL_FAILED: ${errorMessage(error) ?? 'unknown failure'}`);
    process.exitCode = 1;
  }
}

if (isDirectRun(import.meta)) void main();
