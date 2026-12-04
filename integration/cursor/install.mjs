import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { bridgeScript, isDirectRun, jsonMcpPlan, projectRoot } from '../shared.mjs';

export const actor = 'cursor';
export const requiredNode = process.execPath;

export function userConfigPath(home = homedir()) {
  return join(home, '.cursor', 'mcp.json');
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cursorCliVersion() {
  try {
    const root = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'cursor-agent', 'versions');
    if (!existsSync(root)) return null;
    const found = readdirSync(root)
      .filter(name => existsSync(join(root, name, 'index.js')))
      .sort((a, b) => statSync(join(root, b, 'index.js')).mtimeMs - statSync(join(root, a, 'index.js')).mtimeMs);
    return found[0] ?? null;
  } catch {
    return null;
  }
}

function projectMcpSummary() {
  const path = join(projectRoot, '.cursor', 'mcp.json');
  const summary = {
    path,
    exists: existsSync(path),
    precedence: 'project_overrides_user_for_same_server_name',
  };
  if (!summary.exists) return summary;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    const servers = isRecord(value) && isRecord(value.mcpServers) ? Object.keys(value.mcpServers) : [];
    summary.server_names = servers;
    summary.has_mesh = servers.includes('mesh');
    summary.grix_server_names = servers.filter(name => /grix/i.test(name));
  } catch {
    summary.json = 'invalid';
  }
  return summary;
}

function parseArgs(argv) {
  let install = false;
  let configPath = userConfigPath();
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--install') install = true;
    else if (arg === '--help' || arg === '-h') return { help: true };
    else if (arg === '--config') {
      const next = args[++i];
      if (!next) throw new Error('Missing path after --config.');
      configPath = resolve(next);
    } else if (arg.startsWith('--config=')) configPath = resolve(arg.slice('--config='.length));
    else throw new Error(`Unknown argument: ${arg}; use --install or omit arguments for dry-run.`);
  }
  return { help: false, install, configPath };
}

const HELP = `AgentsBridge MCP installer for Cursor

Usage:
  node install.mjs                 Dry-run the user config. Writes nothing.
  node install.mjs --install       Write the user config if it differs.
  node install.mjs --config <path> Plan or write a fixture file instead.

Default target: %USERPROFILE%\\.cursor\\mcp.json
`;

async function main() {
  try {
    const args = parseArgs(process.argv);
    if (args.help) {
      console.log(HELP);
      return;
    }
    if (!existsSync(requiredNode)) throw new Error(`Required Node executable not found: ${requiredNode}`);
    if (!existsSync(bridgeScript)) throw new Error(`AgentsBridge MCP entrypoint not found: ${bridgeScript}`);

    const plan = jsonMcpPlan(args.configPath, actor, requiredNode);
    const summary = {
      mode: args.install ? 'install' : 'dry-run',
      result: plan.changed ? (args.install ? 'installed' : 'would_install') : 'unchanged',
      config_path: plan.path,
      config_exists: plan.existed,
      changed: plan.changed,
      mesh: plan.summary.mesh,
      removed_servers: plan.summary.removed_servers,
      preserved_servers: plan.summary.preserved_servers,
      backup: null,
      would_backup: plan.changed && plan.existed,
      cli_version: cursorCliVersion(),
      cursor_config_dir: process.env.CURSOR_CONFIG_DIR ? 'set' : 'unset',
      project_mcp: projectMcpSummary(),
    };
    if (args.install && plan.changed) {
      summary.backup = (await plan.publish()).backup;
      summary.config_exists = true;
    }
    console.log(JSON.stringify(summary, null, 2));
  } catch (error) {
    console.error(`CURSOR_MCP_INSTALL_FAILED: ${error.message}`);
    process.exitCode = 1;
  }
}

if (isDirectRun(import.meta)) void main();
