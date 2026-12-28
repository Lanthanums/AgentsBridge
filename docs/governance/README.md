# AgentsBridge 开发导航

[5.0.0 的行为变更和验证入口](v5.md)列出 22 项兼容约定。

从下表选择改动范围。先确认数据由哪个模块管理，再沿调用关系检查接口和测试。

先查[5.0 修改边界](architecture-map.md#50-修改边界)，从[生产入口与依赖方向](architecture-map.md#生产入口与依赖方向)定位调用方，在[状态所有权表](architecture-map.md#状态配置权限及日志)确认写入方。查对外行为可直接读[运行架构](../architecture.md)、[工具协议](../mcp-contract.md)、[事件约定](../events.md)与[命令行能力](../cli-capabilities.md)。

## 选择改动范围

表中用例用于快速复现。首次准备见下方验收步骤。从仓库根目录按路径执行，例如 `node --test --test-concurrency=1 tests/task-admission.test.mjs`。跨行改动要覆盖所有受影响的入口。

| 需要改变的行为 | 从哪里追踪 | 先跑哪组用例 |
| --- | --- | --- |
| [工具字段、身份和可见性](architecture-map.md#权限接入与工作区) | [MCP](../../src/bridge/mcp.mjs) → [RPC](../../src/bridge/bridge-rpc.mjs) 和[授权](../../src/bridge/bridge-access.mjs) | [工具绑定](../../tests/mcp-binding.test.mjs)、[RPC](../../tests/bridge-rpc.test.mjs) |
| [派工、排队与停止](architecture-map.md#派工与终态) | [准入](../../src/bridge/task-admission.mjs)、[调度](../../src/bridge/task-scheduler.mjs)、[引擎](../../src/bridge/engine.mjs)、[终态](../../src/bridge/terminal-state.mjs) | [请求去重](../../tests/task-admission.test.mjs)、[调度](../../tests/task-scheduler.test.mjs)、[发布顺序](../../tests/engine-publication.test.mjs) |
| [预算、用量与执行时限](architecture-map.md#合作任务与预算) | [额度定义](../../src/bridge/budget.mjs)、[准入与结算](../../src/bridge/budget-runtime.mjs)、[用量](../../src/bridge/usage-events.mjs)、[活动时钟](../../src/bridge/task-activity.mjs) | [预算](../../tests/planning.test.mjs)、[任务时限](../../tests/task-activity.test.mjs)、[已接工作与停止](../../tests/mesh.test.mjs) |
| [评审、交付与交接](architecture-map.md#评审交付与引用) | [交付](../../src/bridge/deliverables.mjs)、[完成规则](../../src/bridge/completion.mjs) | [评审](../../tests/reviewer.test.mjs)、[交付](../../tests/delivery.test.mjs)、[上游](../../tests/upstream.test.mjs) |
| [CLI 选择、进程与会话](architecture-map.md#模型与原生会话) | [发现](../../src/bridge/discover.mjs)、[目录查询](../../src/bridge/execution-options.mjs)、[模型来源](../../src/bridge/model-catalog-source.mjs)、[执行](../../src/bridge/worker-runtime.mjs) | [选择顺序](../../tests/cli-discovery.test.mjs)、[目录查询](../../tests/model-catalog-queries.test.mjs)、[协议选项](../../tests/adapter-configuration.test.mjs)、[会话恢复](../../tests/adapter-sessions.test.mjs)、[进程与传输](../../tests/rpc-process.test.mjs)、[进程生命周期](../../tests/worker-runtime.test.mjs) |
| [事件、恢复与分页](architecture-map.md#事件与持久化) | [事件信封](../../src/bridge/event-envelope.mjs)、[日志](../../src/bridge/journal.mjs)、[驻留与冷读](../../src/bridge/collaboration-cache.mjs)、[投影类型](../../src/projection.d.ts) | [日志恢复](../../tests/journal-checkpoint.test.mjs)、[投影](../../tests/lifecycle-projection.test.mjs)、[分页](../../tests/paging-models.test.mjs) |
| [桌面请求、回执与重试](architecture-map.md#桌面操作与订阅) | [请求表](../../src/desktop/request-contract.mjs)、[回执](../../src/desktop/desktop-replies.mjs)、[任务草稿](../../src/ui/task-dispatch.ts) | [桌面通信](../../tests/desktop-ipc.test.mjs)、[草稿](../../tests/task-dispatch.test.mjs)，契约变动再跑 `npm run check:types` |
| [便签选中、订阅与历史](architecture-map.md#便签会话与窗口) | [桌面会话](../../src/desktop/collaboration-session.mjs)、[订阅](../../src/ui/collaboration-feed.ts)、[视图模型](../../src/ui/model.ts) | [会话](../../tests/desktop-session.test.mjs)、[实时订阅](../../tests/live-subscription.test.mjs)、[渲染器订阅](../../tests/collaboration-feed.test.mjs)、[界面状态](../../tests/ui-model.test.mjs) |
| [样式、窗口与输入](architecture-map.md#样式与输入) | [视觉变量](../../src/ui/tokens.css)、[窗口控制](../../src/desktop/window-controller.mjs) | [几何](../../tests/window-geometry.test.mjs)、[手势](../../tests/window-drag.test.mjs)，再执行 `npm run verify:design` |
| [桥配置和客户端接入](architecture-map.md#服务身份与运行环境) | [配置读取](../../src/bridge/config.mjs)、[配置发布](../../integration/shared.mjs) | [配置](../../tests/bridge-config.test.mjs)、[安装规划](../../tests/integration.test.mjs) |
| [回放样本与分页夹具](architecture-map.md#验收证据与范围) | [事件文件](../../scripts/fixture-events.mjs)、[样本生成器](../../scripts/make-replay.mjs)、[分页历史](../../scripts/desktop-qa-history.mjs) | [隔离生成与发布](../../tests/replay-fixture.test.mjs)、[分页](../../tests/desktop-qa-history.test.mjs)、[桌面目标](../../tests/desktop-qa-target.test.mjs) |
| [生成物、打包和验收](architecture-map.md#构建与验收) | [构建清单](../../scripts/build-stamp.mjs)、[安装清单](../../scripts/package-integrity.mjs)、[报告](../../scripts/verification-run.mjs) | [暂存导入](../../tests/staged-runtime-imports.test.mjs)、[编译契约](../../tests/type-contracts.test.mjs)、[生成目录](../../tests/generated-directory.test.mjs)、[报告发布](../../tests/verification-run.test.mjs) |

## 并行开发与验收

- 按[并行边界](architecture-map.md#41-并行修改边界)分配写入范围，各工作树独立构建。共享契约的变更由一方负责生产者、全部调用方和兼容夹具。合并前重查 `npm run check:architecture -- --graph`，`->` 表示运行时依赖，`-types->` 表示类型依赖。
- 自动化工具用 `npm run --silent check:architecture -- --graph-json` 读取全部依赖。`files` 以项目相对路径为键，每项的 `runtime` 和 `type` 分别列出运行时与仅类型依赖。`pathHints` 单列测试中发现的路径和行号。检查失败时不输出 JSON。
- 用 `npm run --silent check:architecture -- --affected src/bridge/journal.mjs` 查询受影响文件。路径从仓库根目录起算，可重复传入 `--affected`。核对架构通过后，JSON 的 `changed` 列出输入，`runtime` 和 `typeOnly` 把每个调用文件指向一条链上的下一项，沿值追踪即可到达改动文件。两条链都存在时优先显示运行时路径。
- `tests` 列出可交给 Node 的测试入口，`typeTests` 列出由类型检查覆盖的用例。两者包含通过间接引用受影响的文件和直接指定的测试。当前图不覆盖已删除文件、未导入的配置及运行时拼接的路径。查询只用于选择先跑的用例，合入前仍需全量验收。
- 在 Windows 上可运行 `npm run --silent check:architecture -- --affected scripts/content-hash.ps1` 追踪安装、图像发布和主界面截图验收的共同依赖。[Windows 脚本检查](../../scripts/powershell-imports.mjs)识别 `scripts/` 下通过 `Join-Path`、`$PSScriptRoot` 和固定路径加载的脚本及 Node 入口。`tests/fixtures/` 中的 PowerShell 脚本校验语法，可从 `pathHints` 查测试引用，运行时传入的脚本和替身不记为依赖。非 Windows 环境不含此部分。动态回调和 JS 拼接命令仍需单查。
- 在干净的 Windows 工作树使用 Node.js 24。按[持续集成](../../.github/workflows/verify.yml)顺序运行 `npm ci`、`npm run check:architecture`、`npm run check:types`、`npm run build`、`npm test`。完成外观检查后，用 `npm run --silent seal:native` 封存已测程序，再用 `npm run package:desktop -- --native-sha256 <摘要>` 组装桌面包。详细顺序见[桌面构建说明](../../README.md)。
- 查看 `pathHints` 中额外的测试路径、目标文件和行号。它收录直接写明的路径及 `join`、`resolve` 末尾的固定片段。线索可能来自复制清单或模拟数据，需查看上下文。改动脚本或它依赖的模块时，还要查找动态启动参数和替身。例如回放用例在[临时项目](../../tests/fixtures/cli-probe.mjs)中启动生成器，能检出它意外依赖桌面代码的问题。
- 运行测试放在 `tests/` 下，用 `.test.mjs` 作文件后缀。可按功能分子目录。类型用例用 `.types.ts`，默认放在 `tests/node/`（主机）或 `tests/`（渲染器），新增层级时由对应编译项目直接收录。共享夹具放在 `tests/fixtures/`，避免从测试用例导入实现。依赖图测试会检查每个夹具是否有调用方或可定位的测试路径。
- 首次做界面验收时用 `npm run prepare:chromium` 和 `npm run prepare:electron` 准备锁定的运行环境。界面、原生和发布改动按[验收范围](architecture-map.md#验收证据与范围)追加浏览器与暂存应用验证。
- 离线验收使用夹具和隔离目录。按工作流的 `--installed` 参数选择整套桌面包内的 `AgentsBridge.exe`，`verify:ui` 使用 `--presentation-only` 避免驱动真实指针。真实供应方调用、覆盖安装和操作当前桌面指针需单独安排。
- 修改公开契约时，一并更新[变更和验证入口](v5.md)。运行[开发文档检查](../../tests/development-guide.test.mjs)，核对文档链接和脚本名称。
- 在合入前查阅[有意并存的技术方案](architecture-map.md#有意并存的技术方案)。发布时使用合成样例，避免携带用户数据和本地诊断内容。
