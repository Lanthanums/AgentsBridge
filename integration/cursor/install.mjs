import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isJsonObject } from '../../src/bridge/json-object.mjs';
import { isDirectRun } from '../../src/bridge/entrypoint.mjs';
import { errorMessage } from '../../src/bridge/system-errors.mjs';
import { configSnapshot, installerTarget, installJsonMcp } from '../shared.mjs';
import { cursorLayout, projectRoot } from '../../src/bridge/discover.mjs';

// Cursor uses the same relative path under the user home and the project.
export function userConfigPath(home = homedir()) {
  return join(home, '.cursor', 'mcp.json');
}

function cursorCliVersion() {
  try {
    // The installer reports the newest script on disk. Launch selection
    // instead uses version directory dates and accepts explicit overrides.
    const { versions, script } = cursorLayout;
    if (!existsSync(versions)) return null;
    const candidates = readdirSync(versions).filter(name => existsSync(join(versions, name, script)));
    if (candidates.length < 2) return candidates[0] ?? null;
    let newest = null;
    let modified = -Infinity;
    for (const name of candidates) {
      const time = statSync(join(versions, name, script)).mtimeMs;
      if (time > modified) {
        newest = name;
        modified = time;
      }
    }
    return newest;
  } catch {
    return null;
  }
}

function projectMcpSummary() {
  const path = userConfigPath(projectRoot);
  const summary = {
    path,
    exists: existsSync(path),
    precedence: 'project_overrides_user_for_same_server_name',
  };
  if (!summary.exists) return summary;
  try {
    /** @type {unknown} */
    const value = JSON.parse(configSnapshot(path).text.replace(/^\uFEFF/, ''));
    const servers = isJsonObject(value) && isJsonObject(value.mcpServers) ? Object.keys(value.mcpServers) : [];
    return {
      ...summary,
      server_names: servers,
      has_mesh: servers.includes('mesh'),
      grix_server_names: servers.filter(name => /grix/i.test(name)),
    };
  } catch {
    return { ...summary, json: 'invalid' };
  }
}

/** @param {string[]} argv */
function parseArgs(argv) {
  let install = false;
  let configPath = null;
  const args = argv.values();
  for (const arg of args) {
    if (arg === '--install') install = true;
    else if (arg === '--help' || arg === '-h') return { help: true };
    else if (arg === '--config' || arg.startsWith('--config=')) {
      const path = installerTarget(arg, args, configPath);
      if (!path)
        throw new Error('Missing path after --config.');
      configPath = path;
    } else throw new Error('Unknown argument. Use --help for available options.');
  }
  return { install, configPath: configPath ?? userConfigPath() };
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
    const args = parseArgs(process.argv.slice(2));
    if ('help' in args) {
      console.log(HELP);
      return;
    }
    // Inspect project precedence before writing even if --config names that file.
    const project = projectMcpSummary();
    const { report, exists } = await installJsonMcp(args.configPath, 'cursor', args.install);
    console.log(JSON.stringify({
      ...report,
      config_exists: exists,
      cli_version: cursorCliVersion(),
      cursor_config_dir: process.env.CURSOR_CONFIG_DIR ? 'set' : 'unset',
      project_mcp: project,
    }, null, 2));
  } catch (error) {
    console.error(`CURSOR_MCP_INSTALL_FAILED: ${errorMessage(error) ?? 'unknown failure'}`);
    process.exitCode = 1;
  }
}

if (isDirectRun(import.meta)) void main();
