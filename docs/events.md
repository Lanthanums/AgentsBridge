# 结构化事件与订阅

持久化事件使用 event-schema.json 定义的 v2 信封。seq 全局递增，新事件使用字符串 id 保证幂等，读取旧记录时同时比较编号的类型和值，time 使用 UTC，project_id、collab_id、task_id 和 agent 表明归属。协作事件用 epoch 标识代际，全局事件（例如 bridge.reloading）的 collab_id 为 null，可以省略 epoch。日志先 fsync，再发布；UI 根据日志投影。

| 事件 | data 与语义 |
|---|---|
| project.registered | id、canonical cwd、title。新请求的空字符串编号按未填处理，历史未归类记录只在查看时标注 |
| collaboration.started | 目标、cwd、预算、reviewer、完整 upstream handoff。可选 request_key 用于核对同一请求号是否仍指向原始创建意图 |
| participant.joined / participant.left | agent |
| task.queued | 每个 task_id 对应一次派工。记录接收者、正文、模型选择、写范围、重试关系等派工参数及入队时间 |
| task.running / retrying / completed / failed / cancelled | 记录时间、恢复原因、摘要、result_ref 或原始错误。状态更新保留原派工信息和已有的任务自报 |
| agent.completion_reported | 活跃任务的自报摘要与交付引用，由 CLI 结束及后续验收各自确认生命周期 |
| message.sent / message.delivered | from、to、type=request/result/review、body、reply_to；自动派工的 sent 记录 routing（首选、实选、类型、复杂度、可选验收条件）；由 send 保存的派发消息附带可选 admission_key，用于识别可补齐的同一请求；大内容只传引用 |
| process.started / processes.terminated | 桥托管 host PID；清理结果 verified/errors。停止事件不冒充清理已完成 |
| process.cleanup_failed | 原始清理错误、可选 original_error；未确认退出的进程继续占用调度容量和写锁，不能靠模型完成报告解锁 |
| session.bound | session_id；恢复必须验证相同 id |
| collaboration.coordinator | agent；发起者可选择各 CLI 模型和思考强度 |
| execution.selected / execution.configured | 所选 model、reasoning_effort，或 requested/applied/verification；不以提示词或模型自述冒充配置成功 |
| agent.state | waiting/working/thinking/tool/suspected_stall/failed；推断标记、silent_since、历史 P95。UI 不显示假进度 |
| agent.progress / decision.recorded | 自述 text 与 self_reported，或 handoff 关键决策 |
| command.started / command.updated / command.completed | id、attempt、run、command、started_at、native_status、exit_code（未知 null）、summary、output_ref。尝试和本次命令均从 1 起，明确的新开始会另开一条，稀疏更新只补本次。无起始帧的结果保留且不推断开始时间，旧日志显示尝试次数未知 |
| output.batch / cli.event / cli.batch | 摘要或 native_type/count，以及完整输出 ref={path,sha256,bytes} |
| usage.started | 记录从 1 起的 attempt。每次实际启动的尝试单独计量，旧任务不补记 |
| usage.checkpoint | 当前尝试最新的有效读数，仅在读数变化时记录。同一执行者和原生会话的累计值只计新增部分 |
| usage.recorded | 完成、失败或硬超时的尝试按 attempt 和 outcome 结算。tokens、cost_usd 优先取本次最终已知值，再用最后一次可核实读数。未知保持 null，异常金额另存 cost_issues |
| usage.adjusted | 仅本地用户核对同一来源的美元退款后，按 usage_seq 和凭据编号登记对账结果。保留原记录，不增加可用预算 |
| budget.exhausted | reason；拒绝新增工作请求，已分配任务继续交付和回传结果，epoch 不变 |
| budget.updated | previous、budget、reason、可选 profile、更新后的 exhausted；可重放的协调者扩容记录，不重置用量 |
| agent.unavailable | 原始限额/余额错误 error；停止自动回投唤醒，显式执行成功后解除 |
| result.notification_failed / result.notification_delivered | error（失败时）、to、reply_to；原工作结果独立持久化，回投失败不阻塞验收 |
| metric.first_event / metric.samples / metric.silence | latency_ms、first_event_ms、gaps_ms 或单次静默间隔，供按 agent 的静默分布统计 |
| agent.hard_limit | hard_ms、retry；仅此独立硬上限触发一次恢复，不是静默阈值 |
| artifact.delivered | path、sha256、bytes、summary、shared；来源由 envelope task_id/agent 记录，新写入的 manifest_pending 表示清单待同步，可选 request_key 绑定本次操作 |
| artifact.manifest_published | delivery_id 对应已写入 manifest.json 的最后一笔交付。旧回执不能清除更新的待办，不产生第二次交付或验收 |
| review.requested / review.dispatched / review.decision_pending / review.recorded | summary、artifacts、reviewer 或 accept/feedback。完成声明本身不等于 done |
| collaboration.state | awaiting_review / needs_work / done，与 stopped 严格分开 |
| collaboration.stopped | reason。正常递增 epoch，缺失或已达上限时由终态和授权撤销共同阻止迟到的输出、回投和派工 |
| handoff.generated | path、sha256、summary、status。每个新版本独立保存，续做前核对所选文件和交付摘要。历史原件已被覆盖时明确标示不可用 |
| handoff.failed | error；不阻止停止时杀进程，UI 可显式重试清理与交接 |
| ui.closed / ui.launch_failed | 用户关闭抑制或启动失败；消息仍在日志中 |

预算准入计入进行中的已知读数。取消和中断恢复随任务状态结算最后一次持久读数，用户停止后不再补发用量。费用和退款的核对步骤见[工具协议](mcp-contract.md)。

自动评审在 `task.queued` 后用 `review.dispatched` 绑定评审任务，随后才交给调度器。后续停止或新工作使评审失效时，取消流程使用该任务身份。

Cursor 的 `execution.configured` 记录已随本轮启动发送的 CLI 型号参数，在该轮产生已核验的会话绑定后发布。绑定之前的启动或协议失败只记录其失败结果。

默认 `history` 继续按原始 `message.sent` 记录分页。桌面指定 `visible_only: true`，按界面可显示的消息计算页长、首尾序号和 `has_older`。内部消息和旧格式回投仍在原始日志中。订阅继续使用原有全局事件游标。

界面使用事件信封的 ID 关联气泡、时间线和到达提示，并从信封读取合作、任务、时间和序号。派发载荷中的请求 ID 继续用于派发契约。

任务内的命令分页按原生命令 ID、attempt、run 选择最新事件。缺少明确次数的旧日志仍按原 ID 读取，与新记录分开。历史页和在线订阅交错到达时，界面保留每条命令较大 seq 对应的状态。

命令页按该页最新事件的信封 ID 提供 `started_at_by_event` 和可选的 `started_seq_by_event`，分别表示同一命令最近一次显式开始的时间和序号。时间用于显示，序号区分同一原生标识的多次执行。`events` 仍返回原始记录，旧页游标仍取该页最旧的最新事件。没有开始序号的旧记录沿用已有时间证据。

稀疏的命令页还可返回 `inherited_fields_by_event`。它按最新事件的信封 ID 为缺失的命令名、摘要、输出引用、退出码和原生状态提供同次执行中的最近值。旧记录缺少任何开始证据时，以同一命令键的顺序记录为范围。每个字段包含 `seq` 和 `value`，显式空值与零值也保留。此映射附着于已选页，`events` 和游标继续来自原始日志。

历史与实时投影也从回投任务的 `task.failed` 恢复失败告警，从 `task.completed` 清除对应告警。单独的通知事件仍报告入队前的失败，并供既有订阅方读取。

交付事件从信封的 `task_id` 和 `agent` 取来源。协作快照、清单和 renderer 将这两个值投影为 `source_task` 和 `source_agent`。旧 v2 交付可以省略字节数。

订阅使用 localhost HTTP NDJSON：GET /events?after=N 携带 Authorization: Bearer 当前用户 token。先按 seq 补读历史，再推送新事件。heartbeat 是传输心跳，不写入合作日志；断线只需保存最后 seq 并重连。token 不得放 URL 或分享。

命令行入口：node scripts/mesh.mjs subscribe '{"after":0}'。完整 stdout 可重定向到 JSONL；UI 使用 --replay 路径即可投影历史，回放有显著标识，不执行真实控制。

每合作 manifest 与 handoff 位于数据目录 collaborations/ID。新交接每版使用独立路径，交接详情可逐版查看或跳回最新。`readRef` 携带路径与对应 `sha256` 时可读取获准的历史版本，只有路径时只允许当前交接。读取后先核验原始字节，旧版已覆盖或丢失时提示原版本不可用。交接只保存产物引用，发起下一轮仍核对最新交接和产物。命令输出与原生 JSON 位于内容寻址 blobs。带 `full_ref` 的结果消息在 `body` 中保存原文前缀，引用携带路径、哈希和全文 UTF-8 字节数。界面的气泡、时间线和详情共用此规则。内联文本已达到已知的全文字节数时直接使用内联文本，字节数缺失或不一致时通过受限 `readRef` 读取引用。Codex 未提供最终输出时，命令引用使用已归属的流式片段，超出任务的回退缓存额度时在正文标注截断。原生片段继续保存在原生事件批次。

`readRef` 读取规范命名的内容寻址文件时，用文件名中的 SHA-256 核对同一次读取取得的原始字节，校验通过后才解码正文。字节与地址不一致时返回 `BLOB_HASH_MISMATCH`。离线回放对标准 `blobs` 目录下的摘要文件使用同一校验，缺附件时保留原提示。未使用摘要命名的旧正文文件继续按路径读取。

桌面界面可在本地 `readRef` 请求中指定 `missing_as_null: true`。离线回放缺附件时返回 `null`，有效的空文件返回空字符串，摘要校验失败仍返回错误。默认调用仍会收到原缺件提示文字。此选项在转发实时桥请求前剥离。
