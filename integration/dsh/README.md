# DSH harness

Run from the source checkout that will host the MCP server. Start with the [installation preview](../../README.md#harness-安装). The [installer](install.mjs) reads the selected DSH profiles. It loads YAML from `profiles/node_modules/yaml` or `node_modules/yaml` under `DSH_HOME`, in that order. The repository development dependency supplies types and test fixtures.

## Profile selection

The default DSH home is `.dsh` under the user's home directory. Each direct child of the profiles directory with a `cordis.patch.yml` is a candidate. Profile boot files stay untouched.

| Option | Effect |
| --- | --- |
| `--profile <name>` | Limit the selection. Repeat the option or separate names with commas. Empty selections fail. |
| `--profiles-dir <path>` | Change the profile root. Repeated values must resolve to the same path. YAML still comes from the DSH home. |
| `--dry-run` | Explicit preview. Cannot be combined with `--install`. |
| `--install` | Apply the plan separately to each selected profile. Check the per-profile results. |
| `--help` | Print usage. |

For a single profile preview, run `node integration/dsh/install.mjs --profile acp`.

## Migration

The installer keeps one `mcp-mesh` entry for `@deepseek-ai/dsh-mcp-client`. Its config sets `serverName` to `mesh`, `transport` to `stdio`, and `AGENTSBRIDGE_AGENT` to `dsh`. The [shared configuration](../shared.mjs) supplies the executable and server arguments. No session token goes into the profile.

The installer recognizes the old mesh ID, the mesh server name and legacy mesh commands. It removes Grix entries only when they also describe MCP servers. Standalone plugins and sibling operations are preserved. It edits the YAML document, retains the BOM and newline convention, and checks the emitted values including large integers before publishing. An invalid candidate leaves that profile unchanged. The installer reads back each written profile to verify it.

## Verification

Restart the affected DSH sessions after installing. Run `node integration/dsh/smoke.mjs` for a real stdio handshake. It accepts `--mode scoped`, `--mode unmanaged` and `--mode auto`. See [session selection and protocol checks](../mesh-smoke.mjs) and the [MCP contract](../../docs/mcp-contract.md).

The check reports CLI availability separately from transport success. Exit code 0 indicates success, 1 indicates a failed check and 2 indicates a usage or session selection error. Errors include a filtered stderr tail if available. The tool does not retry a failed request or count it as a delivery.
