# AgentsBridge MCP contract v2

All harnesses use `src/bridge/mcp.mjs`; do not fork tool names or invent transport formats.
The bridge is the authority; MCP is an optional producer of richer events. JSONL CLI
observation, UI launch, control, journaling and replay work without MCP.

| Tool                   | Parameters (required in bold)                                    | Authoritative event            |
| ---------------------- | ---------------------------------------------------------------- | ------------------------------ |
| mesh_create            | **cwd, goal**, project_id, title, participants[], upstream, budget_profile, budget, execution{agent:{model,reasoning_effort}} | collaboration.started |
| mesh_send              | **to, body**, collab_id, epoch, id, write_scope[], routing{kind,complexity,acceptance}, execution{model,reasoning_effort} | message.sent, task.queued |
| mesh_models            | **to**, cwd, model                                               | actual CLI catalog; no model turn |
| mesh_budget            | collab_id, epoch; for updates: profile and/or budget, **reason** | read only or budget.updated |
| mesh_check / mesh_wait | **task_id**, ms ≤10000 for wait                                  | read only                      |
| mesh_deliver           | **task_id, path**, collab_id, epoch, summary, shared             | artifact.delivered + manifest  |
| mesh_progress          | **text**, task_id, collab_id, epoch                              | agent.progress (self_reported) |
| mesh_decision          | **text**, collab_id, epoch                                       | decision.recorded              |
| mesh_complete          | **summary**, collab_id, epoch, artifacts[{path,sha256}]          | agent.completion_reported / review.requested |
| mesh_review            | **accept**, feedback, collab_id, epoch; designated reviewer only | review.recorded                |
| mesh_status            | none                                                             | read only                      |

Managed CLI sessions receive a collaboration/epoch/agent scoped capability token.
Scope is enforced by the bridge, not by model instructions. User stop/review control
is deliberately absent. The UI calls the owner's local control API directly.
Unmanaged harnesses use the current-user endpoint token and must provide collab_id.
When an SDK filters inherited environment variables, the bridge binds the real
MCP process ancestry to a live managed CLI Job host and returns the credential
assigned to that worker at launch. Starting host retirement closes new bindings.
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
