# AgentsBridge MCP contract v2

All harnesses use `src/bridge/mcp.mjs`; do not fork tool names or invent transport formats.
The bridge is the authority; MCP is an optional producer of richer events. JSONL CLI
observation, UI launch, control, journaling and replay work without MCP.

Each stdio line carries one JSON-RPC message. Notifications have no response
and cannot dispatch tools. Malformed JSON and invalid requests affect only
their own line. Tool arguments must be an object when supplied. An absent
or null arguments field means an empty object. Tool failures use isError
with a text result.

| Tool                   | Parameters (required in bold)                                    | Authoritative event            |
| ---------------------- | ---------------------------------------------------------------- | ------------------------------ |
| mesh_create            | **cwd, goal**, request_id, project_id, title, reviewer, participants[], upstream, upstream_sha256, budget_profile, budget, execution{agent:{model,reasoning_effort}} | collaboration.started |
| mesh_send              | **to, body**, collab_id, epoch, id, write_scope[], routing{kind,complexity,acceptance}, execution{model,reasoning_effort} | message.sent, task.queued |
| mesh_models            | **to**, cwd, model                                               | actual CLI catalog; no model turn |
| mesh_budget            | collab_id, epoch; for updates: profile and/or budget, **reason** | read only or budget.updated |
| mesh_check / mesh_wait | **task_id**, ms ≤10000 for wait                                  | read only                      |
| mesh_deliver           | **task_id, path**, request_id, collab_id, epoch, summary, shared             | artifact.delivered + manifest  |
| mesh_progress          | **text**, task_id, collab_id, epoch                              | agent.progress (self_reported) |
| mesh_decision          | **text**, collab_id, epoch                                       | decision.recorded              |
| mesh_complete          | **summary**, collab_id, epoch, artifacts[{path,sha256}]          | agent.completion_reported / review.requested |
| mesh_review            | **accept**, feedback, collab_id, epoch; designated reviewer only | review.recorded                |
| mesh_status            | none                                                             | read only                      |

Only a caller that already has mesh_create can designate an optional reviewer
(user by default, or an identified worker kind). Managed workers cannot create
a round. Tool arguments must follow tools/list, including nested objects and
array items. In 5.0.x an otherwise successful call with undeclared fields
preserves the JSON result in the first content item and appends a text warning
naming the first unknown field. Starting in 5.1 such requests fail with
UNDECLARED_ARGUMENT before dispatch. Existing validation and identity checks
still apply during the transition.

Use a nonblank request_id for each mesh_deliver operation. Repeating the same
request returns the recorded event_id and original digest even if the file changed.
After a round stops, only an owner can retrieve an existing receipt with
the original parameters. This read cannot publish files or restart work.
A revoked grant stays revoked. Submit changed files with a new ID in a live round. Conflicting reuse
returns IDEMPOTENCY_CONFLICT. Without a key each declaration is a new version.
The journal is authoritative. A receipt with manifest_pending means the file
list will be rebuilt in the background. This does not constitute approval.

For a new creation, the owner can allocate a nonblank request_id. Keep that
identifier and the parameters until the receipt arrives. A retry returns the
original collaboration in its current state, including after a daemon restart.
Reusing the key for different normalized inputs returns IDEMPOTENCY_CONFLICT.
The note uses its first dispatch ID in a separate creation namespace. An edited
or new draft gets a new identity. Older clients can still omit the key.

Managed CLI sessions receive a collaboration/epoch/agent scoped capability token.
The command-line client keeps this grant for nested calls. A managed host with
a missing grant cannot open the user descriptor, even for installation checks.
In 5.0 their snapshot contains the assigned collaboration and its project only.
Shared activity samples are withheld. Status shows CLI availability without local
commands, paths or launch arguments. Use the owner interface for full diagnostics.
A content address alone grants no access. The bridge requires a recorded output,
command, message or result in this round, or its published handoff. Use explicit
handoff to carry context into another round. Clients relying on broader replies
must use owner tooling outside workers during the 5.0 transition.
Scope is enforced by the bridge, not by model instructions. User stop/review control
is deliberately absent. The UI calls the owner's local control API directly.
Unmanaged harnesses use the current-user endpoint token and must provide collab_id.
Progress and decision reports require text and a live collaboration. When supplied,
the epoch must match. The bridge retains up to 500 UTF-16 code units of progress
and 2,000 of a decision.
When an SDK filters inherited environment variables, the bridge binds the real
MCP process ancestry to a live managed CLI Job host and returns the credential
assigned to that worker at launch. The first binding checks the live host and its
creation time against registration, then pins the complete UTC value for every
subsequent bind. Host exit or retirement revokes that grant and its pending reads.
Only the PID denial remains for the lifetime of the daemon. A fresh registration
can replace it. Cursor rotates the grant for each process while retaining its
verified conversation and profile. Starting host retirement closes new bindings.
Only an explicit null ancestry result selects unmanaged access. Unregistered
job hosts cannot acquire owner privileges through a filtered SDK. Model and
protocol probes receive the local CLI profile with no worker credentials.
They cannot start an owner client. Explicit MCP handshake tests use a separate
stdio transport and preserve the selected harness's identity. A missing or
malformed grant stops startup. The grant must name the verified endpoint and
use a separate worker token. Older replies may omit agent and delegate_depth.
`mesh_status.mesh` reports actor, binding (`explicit`, `process`, `unmanaged`),
collab_id, epoch and delegate_depth. Managed sessions hide mesh_create; requests
derive delegation depth from the active task and cannot exceed A→B→C (depth 2).
send returns task_id immediately. Repeated ids with differing bodies are errors.
The durable queue record confirms admission. If the request stopped after its
message was saved, explicitly repeating the same ID and intent can finish
admission under the current collaboration and budget limits. The original task
ID and resolved recipient are reused. Older incomplete messages without an
intent key return `TASK_ADMISSION_INCOMPLETE`.
The tool schema accepts the legacy `mesh_send.from` field. MCP sets the
effective sender to its configured actor.
Messages are limited to 32 KiB; tool output and file contents are disk references.
Stopping invalidates all scoped tokens and the epoch before process termination.
Revoking a scoped token closes its incomplete HTTP requests before dispatch.
Already dispatched requests follow each method's settlement and epoch rules.

The creator's MCP actor is the collaboration coordinator. In the desktop UI the
first recipient is the coordinator. Only that coordinator or the local owner may
select execution overrides; other workers may dispatch within their depth/scope
but cannot override model/effort. `mesh_create.execution` sets per-agent defaults;
`mesh_send.execution` changes the selected receiver's configuration for this and
subsequent work. Omitted fields inherit the collaboration's selection, initially
the native CLI defaults. A queued task captures its execution options so later
selection changes cannot alter an already queued request. Native configuration is
applied only at a serialized turn boundary, without changing global CLI settings.

Call `mesh_models` for exact option IDs and supported strengths. DSH/Kimi use ACP
configuration values (including provider-qualified IDs); Codex uses native
model/effort fields; Cursor resolves a listed model family and strength to a real
CLI variant. Cursor lists its exact native IDs in `native_variant_ids`. With no
strength selected, an exact ID is used as listed. With explicit strength, a
matching family takes precedence and uses its preferred `variants` entry.
Unsupported combinations fail explicitly before a model turn.
`execution.selected` records the choice, and `execution.configured` records the
adapter's confirmation source. Parameter acceptance is not a claim about cloud
provider routing beyond what the CLI reports. The desktop owner can use “调整模型后重试”
to correct a failed task while preserving its retry/supersession relationship.

Existing MCP clients must reconnect to refresh their tool schemas. Explicit
requests to supported agents continue to use the specified recipient.

### Choosing an Antigravity model

| 合作需求 | 发起者的选择 |
| --- | --- |
| 日常编码、分析和调试，需要能力均衡的单模型 | 选 `antigravity`，在本轮模型目录可用时显式选 Gemini 4 Neon。 |
| 一项工作需要连续规划、实现、测试和调整 | 选 `antigravity`，从 `mesh_models` 选 Orchestrator (Neon) 的 ID。Neon 负责规划、复杂判断和复核，Hydrogen 负责编辑、构建、跑测试并按计划验证。CLI 的 Orchestrator 使用固定思考配置，省略 `reasoning_effort`。 |
| 希望由 Claude Opus 编写，或由 Hydrogen 做一项明确的验证 | 在 `antigravity` 目录中分别点选可用的独立模型，为对应任务写清交付物、验证命令和通过条件。本机 ACP 目录将 Claude Opus 列为独立模型。桌面 Antigravity App 的编排配置按账户和界面提供。 |

发起人应写明接收方和模型需求。用 `mesh_models` 查看 Antigravity 当前提供的选项，并用 `execution.model` 指定模型。Orchestrator 的测试结果作为交付证据，AgentsBridge 仍由用户或指定 reviewer 验收。

原生编排分工与账户限制见 [Antigravity 模型说明](https://antigravity.google/docs/models?app=antigravity) 和 [Neon 与 Hydrogen 的协作说明](https://antigravity.google/blog/gemini-4-neon-in-google-antigravity)。

### Task routing

Use `to: "auto"` and `routing: { "kind": "routine", "complexity": "low" }`
for a typical small task. Kinds are `routine`, `backend`, `frontend`,
`exploration`, `3d`, `bulk_low_risk`, and `general`; complexity is `low`,
`medium`, or `high`. The coordinator classifies the actual task rather than
relying on keyword matching. Small/familiar work prefers DSH; precision-heavy
backend and other high-complexity work prefer Codex. There is no assumed design
or divergent-ideation specialist. Kimi is used for 3D only when concrete
`acceptance` criteria are supplied and passed to the worker. Only a **large,
repetitive, low-requirement** batch classified as low complexity may auto-route
to Cursor. Without an explicit collaboration model, Cursor uses a non-fast
Grok option with visibly low reasoning effort from the native catalog; if none
exists, the task fails explicitly rather than silently switching providers.

Automatic selection considers locally installed, capability-verified workers,
excluding the sender and workers already marked unavailable or left. A route
can select a worker not listed in `participants` (as with explicit sends).
The response and journal show both preferred and chosen recipients. If no
suitable worker exists, send fails without creating a task; keep the work local
or choose manually. A repeat with the same id returns the originally selected
worker, even if availability changes. For per-task execution overrides, use a
named recipient; auto inherits collaboration settings for the chosen worker.

In a managed turn, `mesh_complete` optionally records the current worker's own
report. The successful CLI turn supplies the completion signal even for text-only
tasks. The coordinator submits the collaboration with `mesh_complete` after all
assigned work has succeeded and result notifications have settled. Failed result
notifications remain visible as warnings and do not invalidate recorded work or
block user review. An exhausted recipient is not automatically awakened again;
retry requires an explicit request. Agents selected
but never assigned work stay on standby. Failed tasks require a successful retry.
The owner can accept a file version independently in the UI. Final acceptance
checks the latest delivered hashes. A new task or file delivery invalidates a
pending collaboration review.

### Budget planning

| Profile | Request rounds | Max hop per request | Reported tokens | Reported USD |
| ------- | -------------: | ------------------: | --------------: | -----------: |
| `small` | 24 | 48 | 600,000 | 15 |
| `standard` (default) | 48 | 96 | 1,500,000 | 30 |
| `complex` | 96 | 128 | 4,500,000 | 65 |
| Hard limit | 256 | 256 | 12,000,000 | 150 |

At creation, `budget_profile` sets the base, and explicit `budget` fields
(`max_rounds`, `max_hops`, `max_tokens`, `max_cost_usd`) override it. Existing
collaborations keep recorded limits. During a collaboration, read `mesh_budget`
before a large fan-out; the coordinator or local owner can raise absolute caps
without resetting consumed rounds/usage. For example:
`mesh_budget({"profile":"complex","reason":"Parallel modules and integration checks"})`.
Profile upgrades never lower an existing limit. An update is journaled along
with its reason and reopens admission only if all exhausted limits are now
above current usage. The collaboration's epoch and delegation depth limit of
two do not change; a single over-hop request is rejected without blocking others.
An update response reads the current budget, request count, and epoch after
synchronous publication.

Budget exhaustion rejects only new work requests. Admitted work, file delivery,
result notification turns, and review still proceed. A notification is bounded
to one per admitted request and remains subject to provider quota and per-task
hard limits. Already admitted work can spend beyond the threshold. The budget
tracks only usage reported by adapters, not a provider bill or prepaid balance.
During synchronous result publication, request admission and the budget response
include any resulting usage in the exhaustion check before its usage event is
committed. The usage totals reflect committed records.
Explicit user stop retains the terminal barrier.
Queue timeouts measure dispatchable scheduler wait; time waiting for a busy CLI
session, global capacity, or overlapping write ownership does not count.

`mesh_wait` waits for a dispatched turn to finish settling within the requested
deadline. Cancellation returns without waiting for process cleanup. When the
deadline expires, the call returns the task's current state.

Fallback: MCP connection failure must be visible in CLI diagnostics. Task replies,
commands and native usage still arrive via the adapter. Users can declare artifacts
and submit/accept review via the local application/API. No failed MCP request is
silently retried or reinterpreted as successful delivery.

### Continuing restricted history

The bridge refuses new assignments and explicit retries when a round has no epoch, or its epoch cannot advance within the safe integer range. Existing work can report outcomes. Emergency stop still closes the round and revokes its grants without inventing a missing number or wrapping a large one. To continue, close the original, wait for cleanup, preview the current handoff and send its exact SHA-256 in `upstream_sha256` with `upstream` to `mesh_create`. A changed handoff requires a fresh preview. A new collaboration and new CLI sessions are created. Ordinary versioned handoffs keep the original optional interface.

### Project identity

For a new collaboration, an omitted or empty `project_id` selects the default for its resolved working directory. Nonempty identifiers are literal, including whitespace. The bridge compares the resolved identity on retries. Legacy records with no usable project remain unclassified (未归类) and are never reassigned by directory.

### Cost review

`mesh_budget` lists `cost_reviews` separately when a cost is negative or supplied as text. Only measured nonnegative numbers contribute to `usage.cost_usd`. A missing cost is unknown. Review a pending amount against the original provider statement outside the bridge. No production adapter authenticates refunds. No adjustment is automatic.

After a human verifies the statement, only the local owner API (`node scripts/mesh.mjs confirmRefund '<JSON>'` in PowerShell) can record the finding. Submit `collab_id` and the exact `usage_seq`, `agent`, `source`, negative numeric `amount` from a pending review, `currency` set to `USD`, a non-secret provider `reference`, and `confirmed` set to true. Do not put access tokens or invoice contents in this reference. Missing sources, other currencies, mismatches and reused references for the same agent in the round are rejected. A matching retry is idempotent. This appends `usage.adjusted` for reconciliation only. It never raises a budget, schedules work, changes a terminal outcome or modifies past records. Managed workers and MCP tools have no confirmation operation.

### Attempt usage

`mesh_check` and `mesh_wait` expose `usage_attempts` on a metered task. Each started attempt has a one-based number. Its latest durable sample is pending until it completes, fails, times out or is cancelled. Unknown token counts remain null. An agent's context size and occupancy are not measurements of spent tokens. Measured session counters are compared only for the same agent and native session. Repeated or older readings cannot add spend. Where the opening balance is unavailable only a measured local amount or observed increase can count.

Admission includes open measurements and any result currently being committed. The totals in `mesh_budget.usage` contain settled amounts. An exhausted budget never interrupts an admitted attempt, its authorized hard-limit recovery or a result notification. A stop settles the last durable sample on task cancellation and ignores late output. No old history is re-billed.
