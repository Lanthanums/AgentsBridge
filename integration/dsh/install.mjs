#!/usr/bin/env node
// AgentsBridge v2 harness installer for DeepSeek Harness (agent: dsh).
//
// Writes exactly one loader patch row per existing DSH profile:
//   - insert:
//       - id: mcp-mesh
//         name: '@deepseek-ai/dsh-mcp-client'
//         config: { serverName: mesh, transport: stdio, command, args, env }
//
// Default is a dry run. Pass --install to write (atomic write + backup).
// Other YAML entries, comments and formatting are preserved by editing the
// parsed YAML document in place instead of re-stringifying a plain object.

import { existsSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { errorMessage } from '../../src/bridge/system-errors.mjs';
import { isDirectRun } from '../../src/bridge/entrypoint.mjs';
import { mcpScript } from '../../src/bridge/discover.mjs';
import {
  backupRoot,
  configSnapshot,
  installerOptionValue,
  installerTarget,
  InstallerUsageError,
  pinnedNode,
  meshConfig,
} from '../shared.mjs';

const ACTOR = 'dsh';
const MESH_ID = 'mcp-mesh';
const MCP_CLIENT_NAME = '@deepseek-ai/dsh-mcp-client';
const HELP = `AgentsBridge v2 harness installer for DSH (dsh)

Usage:
  node install.mjs                 Dry run (default): print the plan only.
  node install.mjs --install       Apply the plan (atomic write + backup).
  node install.mjs --profile acp   Limit to one profile (repeatable/comma list).
  node install.mjs --profiles-dir <path>
  node install.mjs --help

Targets every existing profile directory under <DSH_HOME>/profiles that has a
cordis.patch.yml. Only the mcp-mesh row is added or replaced; old mesh
pointers and Grix-related MCP entries are removed, every other entry is kept.
`;

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {string[]} */
  const profiles = [];
  const options = {
    install: false,
    help: false,
    profiles,
    profilesDir: /** @type {string | null} */ (null),
    dryRun: false,
  };
  const args = argv.values();
  for (const arg of args) {
    if (arg === '--install') options.install = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--profile' || arg.startsWith('--profile=')) {
      const names = installerOptionValue(arg, args)?.split(',').map((name) => name.trim()).filter(Boolean);
      // An unspecified list selects all profiles. An explicit empty list never does.
      if (!names?.length)
        throw new InstallerUsageError('--profile requires a profile name');
      profiles.push(...names);
    } else if (arg === '--profiles-dir' || arg.startsWith('--profiles-dir=')) {
      const path = installerTarget(arg, args, options.profilesDir);
      if (!path)
        throw new InstallerUsageError('--profiles-dir requires a path');
      options.profilesDir = path;
    } else {
      throw new InstallerUsageError('unknown argument');
    }
  }
  if (options.install && options.dryRun) {
    throw new InstallerUsageError('--install and --dry-run cannot be combined');
  }
  return options;
}

/** @param {string} dshHome @returns {typeof import("yaml")} */
function loadYaml(dshHome) {
  const load = createRequire(import.meta.url);
  // Resolve the actual DSH package directory. A bare require can keep walking
  // up past DSH_HOME and silently select the test runner's copy.
  for (const base of [join(dshHome, 'profiles'), dshHome]) {
    const path = join(base, 'node_modules', 'yaml');
    if (!existsSync(path)) continue;
    try {
      const yaml = load(path);
      if (typeof yaml?.parseDocument === 'function' &&
          typeof yaml.isMap === 'function' && typeof yaml.isSeq === 'function') return yaml;
    } catch {
      // Another supported DSH layout may have a working copy.
    }
  }
  throw new Error(`DSH bundled "yaml" dependency was not found or could not be loaded under ${dshHome}.`);
}

/**
 * @typedef {typeof import("yaml")} Yaml
 * @typedef {ReturnType<typeof desiredMesh>} DesiredMesh
 */

/** @param {import("yaml").YAMLMap} row @param {Yaml} yaml */
function serverKind(row, yaml) {
  if (row.has('insert')) return;
  const id = row.get('id');
  const name = row.get('name');
  const config = row.get('config');
  const data = JSON.stringify(row.toJSON());
  if (/grix/i.test(data) && (
    (typeof id === 'string' && /mcp/i.test(id)) ||
    (typeof name === 'string' && /mcp/i.test(name)) ||
    (yaml.isMap(config) && ['transport', 'serverName', 'command', 'url', 'headers'].some(key => config.has(key)))
  )) return 'grix';
  if (id === MESH_ID || (yaml.isMap(config) && config.get('serverName') === 'mesh') ||
      /mesh-mcp\.mjs|codex-bridge[\\/][^"']*mesh/i.test(data)) return 'mesh';
  return undefined;
}

function desiredMesh() {
  return {
    id: MESH_ID,
    name: MCP_CLIENT_NAME,
    config: {
      serverName: 'mesh',
      transport: 'stdio',
      ...meshConfig(ACTOR, pinnedNode),
    },
  };
}

/** @param {ReturnType<typeof parseProfile>} profile @param {DesiredMesh} desired @param {Yaml} yaml */
function rewrite({ doc, root }, desired, yaml) {
  const stats = { added: 0, replaced: 0, removedGrix: 0, meshRows: 0 };

  /** @param {unknown} item @param {boolean} nested */
  function rewriteRow(item, nested) {
    if (!yaml.isMap(item)) return [item];
    const kind = serverKind(item, yaml);
    if (kind === 'grix') {
      stats.removedGrix += 1;
      return [];
    }
    if (kind !== 'mesh') return [item];
    stats.meshRows += 1;
    if (stats.meshRows > 1) return [];
    if (nested && isDeepStrictEqual(item.toJSON(), desired)) return [item];
    const replacement = doc.createNode(nested ? desired : { insert: [desired] });
    replacement.commentBefore = item.commentBefore;
    replacement.spaceBefore = item.spaceBefore;
    stats.replaced += 1;
    return [replacement];
  }

  const keptTop = [];
  let firstInsert;
  for (const entry of root.items) {
    if (!yaml.isMap(entry)) {
      keptTop.push(entry);
      continue;
    }
    const insert = entry.get('insert');
    if (!yaml.isSeq(insert)) {
      keptTop.push(...rewriteRow(entry, false));
      continue;
    }
    const kept = insert.items.flatMap(item => rewriteRow(item, true));
    // Other patch operations can share the wrapper. Only discard a wrapper
    // when this migration emptied its sole operation.
    if (insert.items.length && !kept.length && entry.items.length === 1) continue;
    insert.items = kept;
    firstInsert ??= insert;
    keptTop.push(entry);
  }

  if (!stats.meshRows) {
    if (firstInsert) firstInsert.items.push(doc.createNode(desired));
    else keptTop.push(doc.createNode({ insert: [desired] }));
    stats.added += 1;
  }

  root.items = keptTop;
  // An originally empty [] document should not turn into a single long line.
  if (root.flow && root.items.length > 0) root.flow = false;
  return stats;
}

/** @param {import("yaml").YAMLSeq} root @param {DesiredMesh} desired @param {Yaml} yaml */
function verifyMesh(root, desired, yaml) {
  let matches = 0;
  for (const entry of root.items) {
    if (!yaml.isMap(entry)) continue;
    const insert = entry.get('insert');
    for (const row of yaml.isSeq(insert) ? insert.items : [entry]) {
      if (!yaml.isMap(row)) continue;
      const kind = serverKind(row, yaml);
      if (kind === 'grix') throw new Error('Legacy MCP row remains');
      if (kind !== 'mesh') continue;
      if (!isDeepStrictEqual(row.toJSON(), desired)) throw new Error('Unexpected mesh configuration');
      matches++;
    }
  }
  if (matches !== 1) throw new Error('Expected a single mesh row');
}

/** @param {string} text @param {Yaml} yaml */
function parseProfile(text, yaml) {
  /** @type {import("yaml").Document} */
  const doc = yaml.parseDocument(text, { logLevel: 'silent', intAsBigInt: true });
  if (doc.errors.length) throw new Error('Invalid YAML');
  if (doc.contents == null) doc.contents = doc.createNode([]);
  if (!yaml.isSeq(doc.contents)) throw new Error('Expected a list of loader patch entries');
  return { doc, root: doc.contents };
}

/** @param {string} patchPath @param {Yaml} yaml @param {DesiredMesh} desired */
function planProfile(patchPath, yaml, desired) {
  const source = configSnapshot(patchPath);
  const raw = source.text;
  const bom = raw.charCodeAt(0) === 0xfeff;
  const text = bom ? raw.slice(1) : raw;
  let stage = 'parse';
  try {
    const profile = parseProfile(text, yaml);
    const { doc } = profile;
    stage = 'migration';
    const stats = rewrite(profile, desired, yaml);

    stage = 'verification';
    // Check the full emitted data, including unrelated settings, while the
    // original still owns the path. Numeric map keys must remain distinct.
    const planned = doc.toJS({ mapAsMap: true });
    let next = doc.toString({ lineWidth: 0 });
    if (!next.endsWith('\n')) next += '\n';
    if (text.includes('\r\n')) next = next.replace(/\n/g, '\r\n');
    const parsed = parseProfile(next, yaml);
    verifyMesh(parsed.root, desired, yaml);
    if (!isDeepStrictEqual(parsed.doc.toJS({ mapAsMap: true }), planned))
      throw new Error('Serialized data changed');

    if (bom) next = `\ufeff${next}`;
    return {
      changed: next !== raw,
      stats,
      publish() {
        return source.publish(next, ACTOR);
      },
    };
  } catch {
    // Syntax errors can contain source lines, aliases and private values.
    throw new Error(`YAML ${stage} failed. Check the loader patch and its references.`);
  }
}

/** @param {ReturnType<typeof planProfile>} plan */
function describeAction(plan) {
  const { stats, changed } = plan;
  if (!changed) return 'unchanged';
  const parts = [];
  if (stats.added) parts.push('add mcp-mesh');
  if (stats.replaced) parts.push('replace old mesh pointer');
  if (stats.meshRows > 1) parts.push(`dedupe ${stats.meshRows - 1} extra mesh row(s)`);
  if (stats.removedGrix) parts.push(`remove ${stats.removedGrix} Grix MCP row(s)`);
  return parts.join('; ') || 'no-op';
}

/** @param {string} profilesDir @param {string[]} only */
function discoverProfiles(profilesDir, only) {
  if (!existsSync(profilesDir)) {
    throw new Error(`DSH profiles directory does not exist: ${profilesDir}`);
  }
  const all = readdirSync(profilesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .filter((name) => {
      const patch = join(profilesDir, name, 'cordis.patch.yml');
      return existsSync(patch) && statSync(patch).isFile();
    })
    .sort();
  if (only.length === 0) return all;
  const wanted = [...new Set(only)];
  const missing = wanted.filter((name) => !all.includes(name));
  if (missing.length > 0) {
    throw new Error(`profile(s) without cordis.patch.yml: ${missing.join(', ')} (found: ${all.join(', ')})`);
  }
  return all.filter((name) => wanted.includes(name));
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof InstallerUsageError) {
      process.stderr.write(`error: ${errorMessage(error) ?? 'unknown failure'}\n\n${HELP}`);
      process.exitCode = 2;
      return;
    }
    throw error;
  }
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }

  const dshHome = resolve(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'));
  const profilesDir = options.profilesDir || join(dshHome, 'profiles');
  const yaml = loadYaml(dshHome);
  const desired = desiredMesh();
  if (!existsSync(mcpScript)) {
    throw new Error(`AgentsBridge MCP server not found: ${mcpScript}`);
  }
  if (!existsSync(pinnedNode)) {
    throw new Error(`pinned Node executable not found: ${pinnedNode}`);
  }

  const names = discoverProfiles(profilesDir, options.profiles);
  const mode = options.install ? 'INSTALL' : 'DRY-RUN';
  process.stdout.write('AgentsBridge DSH MCP harness installer (agent: dsh)\n');
  process.stdout.write(`Mode: ${mode}${options.install ? '' : ' — no files will be written'}\n`);
  process.stdout.write(`DSH home: ${dshHome}\n`);
  process.stdout.write(`Profiles: ${names.length}${names.length ? ` (${names.join(', ')})` : ''}\n`);
  process.stdout.write(`MCP server: ${mcpScript}\n`);
  process.stdout.write(`Command: ${pinnedNode} argv=[mcp script] env.AGENTSBRIDGE_AGENT=${ACTOR}\n`);
  process.stdout.write(`Backup root: ${backupRoot}\n\n`);

  let failed = false;
  let changedProfiles = 0;
  for (const name of names) {
    const patchPath = join(profilesDir, name, 'cordis.patch.yml');
    try {
      const plan = planProfile(patchPath, yaml, desired);
      if (!plan.changed) {
        process.stdout.write(`  ${name.padEnd(10)} unchanged  ${patchPath}\n`);
        continue;
      }
      changedProfiles += 1;
      if (!options.install) {
        process.stdout.write(`  ${name.padEnd(10)} would ${describeAction(plan)}  ${patchPath}\n`);
        continue;
      }
      const result = await plan.publish();
      // Re-read from disk: the verification must not trust the in-memory plan.
      const verified = planProfile(result.path, yaml, desired);
      if (verified.changed) {
        throw new Error('post-write verification failed: file still differs from the desired plan');
      }
      process.stdout.write(`  ${name.padEnd(10)} installed (${describeAction(plan)})  ${result.path}\n`);
      process.stdout.write(`  ${' '.repeat(10)} backup: ${result.backup ?? '(new file, no previous content)'}\n`);
    } catch (error) {
      failed = true;
      process.stderr.write(`  ${name.padEnd(10)} ERROR: ${errorMessage(error) ?? 'unknown failure'}\n`);
    }
  }

  process.stdout.write('\n');
  if (failed) {
    process.stderr.write('Result: FAILED — see errors above. Per-profile writes already made are backed up.\n');
    process.exitCode = 1;
    return;
  }
  if (options.install) {
    process.stdout.write(`Result: installed/updated ${changedProfiles} profile(s). Restart the affected DSH sessions to load mcp-mesh.\n`);
  } else {
    process.stdout.write(`Result: dry run complete; ${changedProfiles} profile(s) would change. Re-run with --install to apply.\n`);
  }
}

if (isDirectRun(import.meta)) main().catch((error) => {
  process.stderr.write(`fatal: ${errorMessage(error) ?? 'unknown failure'}\n`);
  process.exitCode = 1;
});
