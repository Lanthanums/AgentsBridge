# AgentsBridge v5.0.0

[简体中文](README.md) · English

AgentsBridge connects local agent CLIs to one Windows desktop note. Assign work, follow progress, inspect files, request revisions, accept results, or stop a collaboration directly. The bridge and its history run locally. Live requests go through your selected CLI and provider.

## What changed

- **Dispatch and delivery.** Reuse a request ID when retrying collaboration creation or a file delivery. The bridge checks file contents and retains earlier handoff versions.
- **History and replay.** A manually selected round stays open when new work arrives. Resume following to jump back to current activity. Replay has a separate simulated stop. Stopping a live collaboration terminates actual tasks.
- **Usage and budgets.** Usage is tracked per attempt. Negative charges await review. At the budget limit the bridge blocks new assignments while admitted work can still deliver results.
- **Worker isolation.** Managed workers can read their authorized collaboration. Windows process supervision covers startup and rejects late writes after a stop. Declared write scopes coordinate work. OS and CLI permissions still govern file access.
- **Upgrades.** A new history index leaves the original log and earlier index intact. Desktop installation checks the backup, validates the staged application, and preserves recovery information if the switch fails.

See the [22 changes and verification notes](docs/governance/v5.md) in Chinese.

## Quick start

This Windows x64 release ships as source. Install Node.js 24, npm, and the Windows .NET Framework 4.x C# compiler. Extract the source archive and open PowerShell in its root. The initial dependency and Electron downloads require network access.

```powershell
npm ci
npm run prepare:electron
npm run build
npm run replay
```

The replay uses synthetic fixtures and makes no model calls. Run `npm test` for the offline test suite. Windows uses software compositing by default. You can pass `--enable-gpu` at launch.

### Connect an agent

Install and sign in to the CLI you want to use. Verify one agent, then launch the app.

```powershell
npm run verify:adapters -- codex
npm start
```

Other selections include `dsh`, `kimi`, `cursor`, and `antigravity`. **Verification makes live requests and may incur charges.** The probe asks the agent to print a fixed marker with a command in a separate workspace, then checks session identity and context after resuming. Only verify the clients you intend to use. Reverify when a CLI update invalidates the local proof. See [CLI verification](docs/cli-capabilities.md).

Choose an agent directly or route by task type, complexity, and budget. Query `mesh_models` for options available on your machine. Select Antigravity explicitly. The [model profiles](docs/model-profiles.md) supply qualitative guidance. Check current availability and pricing with the provider. See the [MCP contract](docs/mcp-contract.md).

## MCP setup

To expose mesh to external clients, preview the relevant commands in a checkout you intend to keep.

```powershell
node integration/codex/install.mjs
node integration/dsh/install.mjs
node integration/kimi/install.mjs
node integration/cursor/install.mjs
```

Review each plan before adding `--install` to the chosen command. These scripts register the current Node executable and the checkout's `src/bridge/mcp.mjs`. They back up existing settings, replace the mesh entry, and remove legacy Grix entries according to each migration plan. Read the guides for [Codex](integration/codex/README.md), [DSH](integration/dsh/README.md), [Kimi](integration/kimi/README.md), and [Cursor](integration/cursor/README.md).

For desktop upgrades in place, you can point the script argument to `resources/app/src/bridge/mcp.mjs` under your verified installation, retaining each client identity and other parameters. Rerunning a source installer selects its checkout again. Once active tasks finish, reconnect mesh or reopen the client.

## Build and upgrade the desktop app

After building, test the checkout, seal the tested Windows helpers once, then package them using their recorded SHA-256 digest.

```powershell
npm test
if ($LASTEXITCODE) { throw 'Tests failed' }
$native = npm run --silent seal:native | ConvertFrom-Json
if ($LASTEXITCODE -or -not $native.sha256) { throw 'Native verification failed' }
npm run package:desktop -- --native-sha256 $native.sha256
```

The output directory retains its historical name, `release/AgentsBridge-v2/desktop`. The manifest carries the application version. Local runtime descriptors include host paths. Keep generated installation folders and personal backups private.

Finish active work and exit the note first. Inspect an existing installation with `npm run --silent install:local -- -InspectInstalled`. Run `npm run install:local` for a new installation or an upgrade with a valid receipt. Older installations without a receipt require a verified `-LegacyDigest`. After an interruption, inspect the state with `npm run --silent install:local -- -InspectRecovery`. Keep the previous application, data snapshot, and attachment archive. Protect newer history when restoring a backup.

## Data and development

The default data directory is `%LOCALAPPDATA%\AgentsBridge\mesh-v2`. Set `AGENTSBRIDGE_HOME` to isolate test data. The append-only log owns history and the SQLite index can be rebuilt. Keep endpoint credentials, conversations, artifacts, client verification records, and configuration backups local.

[Developer guide](docs/governance/README.md) · [Module and state ownership](docs/governance/architecture-map.md) · [Architecture](docs/architecture.md) · [Event contract](docs/events.md)
