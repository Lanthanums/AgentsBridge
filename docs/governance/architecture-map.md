# 模块与状态所有权地图

[开发导航](README.md)

桌面版 5.0.0 保留了 4.1.0 的读取兼容性。验收报告按各次实际加载的包路径、构建指纹和 Electron 版本标识。浏览器应用由 esbuild 打包，Electron main 和桥使用 Node ESM，preload 使用 CommonJS。Windows C# 辅助程序承担进程容器和窗口输入监视。可运行 `npm run check:architecture -- --graph` 逐文件查看静态依赖。`->` 表示 esbuild 的内部运行依赖、本仓库的 C# 编译输入与 Win32 测试替身及 Windows 上由 PowerShell 语法树确认的脚本加载，`-types->` 表示 TypeScript 补充的仅类型依赖，同一目标有运行边时不重复列出。图按源文件归属去重，逐条检查仍保留原始导入写法。测试可通过查询参数或片段隔离 ESM 实例，实际枚举出的带 `#` 文件名保留独立节点。

共享的 `.d.ts` 只开放显式导出。含内部类型的声明模块使用 `export {}` 阻止 TypeScript 把其余声明一并公开。`renderer-api.d.ts` 的历史作用域标记只在模块内部可见。`type-contracts.test.mjs` 按两个实际编译项目核对声明的公开符号，`renderer-contract.types.ts` 从使用方反向检查。

`src/bridge/entrypoint.mjs` 判断 daemon、集成安装器和历史验证脚本是否直接执行。过渡版的 Electron 应用入口由目标包的 `package.json.main` 指定。`version.mjs` 核对声明指向包内的常规文件。发布检查暂存目录，安装预检读取已校验的安装副本，自动启动检查即将交给 Electron 的应用目录。`path-containment.mjs` 提供路径包含判断，`paths.mjs` 持有数据目录、连接描述文件和服务与桌面管道的地址规则。

## 5.0 修改边界

下表按[原决策编号](v5.md)追踪状态与依赖。先查看[事件约定](../events.md)和[工具协议](../mcp-contract.md)，再按受影响的入口选择测试。下文保留 4.1 的迁移背景。

| 编号 | 改动从哪里开始 | 谁负责更新，其他模块怎样使用 |
| --- | --- | --- |
| 01、02 | `journal-index.mjs`、`collaboration-start.mjs` | 事件日志保存原编号，索引按类型检索。创建时补项目号，界面只标注历史缺项 |
| 03、06 | `cli-probe-arguments.mjs`、`mcp.mjs` | 前者决定可验证的测速模式。后者按调用身份给出工具参数，保留 5.0 的额外参数提示 |
| 07、15、16 | `launch-environment.mjs`、`bridge-access.mjs`、`bridge-rpc.mjs` | 启动方指定诊断或工作授权。服务对进程和每次读取复核，引用查询经 Journal。客户端不得自行补全所有者权限 |
| 08、09、10 | `request-receipt.mjs`、`deliverables.mjs` | 创建和交付用请求号找原事件，清单从交付重建。交接按文件路径和摘要读取，核实后才能续做 |
| 11、18 | `desktop/collaboration-session.mjs` | 每个窗口独立保存手动选择、待跟进合作和模拟回放。便签展示订阅结果，原始日志不写入模拟状态 |
| 12、13 | `usage-events.mjs`、`attempt-usage.mjs`、`budget-runtime.mjs` | 适配器提供读数，按尝试计算增量，再由预算判断准入。退款凭据用于对账，不能恢复已撤销的权限 |
| 14 | `task-commands.mjs`、`command-events.mjs` | 尝试号和本次命令序号区分重用编号。详情和头像都使用已知的开始时间 |
| 17、19、22 | `completion.mjs`、`terminal-state.mjs`、`process-transport.mjs` | 派工受代际限制，紧急停止保留终态和撤权屏障。宿主核实进程退出后才释放资源 |
| 20 | `file-publication.mjs`、`publication-recovery.mjs` | 写入方声明预期原件，提交前核对。冲突时保留原件与候选，恢复须验证归属、内容和占用 |
| 04、05、21 | `scripts/release-native.mjs` → `desktop-package.mjs` → `install-desktop.mjs` | 正式包从同一封存件配对应用和 Electron。`install-snapshot.mjs` 备份数据并预建索引，`install-transaction.mjs` 负责试启动、整目录切换和回退 |

## 生产入口与依赖方向

~~~mermaid
flowchart LR
    Host[Agent harness] --> MCP[MCP stdio]
    CLI[本地 mesh CLI] --> Client[桥客户端]
    MCP --> Client
    Renderer[React 便签和回放投影] --> Preload[Electron preload API]
    Preload --> Main[Electron main]
    Main --> DesktopSession[桌面协作会话]
    DesktopSession --> Client
    Client --> HTTP[HTTP RPC 和 NDJSON]
    HTTP --> Engine[合作引擎]
    HTTP --> Catalog[模型目录]
    HTTP --> Journal[JSONL 与 blobs]
    Engine --> Journal
    Journal --> Index[可重建的 SQLite 查询]
    Engine --> WorkerRuntime[Worker 运行时]
    WorkerRuntime --> Adapter[CLI adapter]
    Adapter -->|Cursor 模型配置| Catalog
    Catalog --> Container[管道与 Windows Job Object]
    Adapter --> Container
    Container --> Workers[CLI session]
    Engine --> Rules[合作与 worker 规则]
    Renderer --> Rules
    Index --> Rules
    Main --> Windows[窗口几何与输入辅助程序]
    HTTP -. 请求显示便签 .-> Launcher[独立进程启动器]
~~~

图中启动新 Electron 进程是运行时关系。进程间返向订阅、回调或启动关系和源码 import 环分别验证。

| 边界 | 代码入口与职责 | 稳定契约或调用方 |
| --- | --- | --- |
| 用户和 harness | `scripts/mesh.mjs` 处理可选方法与 JSON 对象，`scripts/scoped-send.mjs` 仅用继承的端点发送一条完整正文，`src/bridge/mcp.mjs`、`integration/*/install.mjs` | CLI 参数、MCP tool schemas、各 harness 的预览与写入方式 |
| 本地服务 | `daemon.mjs` 组合服务并管理关闭信号，准备关闭时同步重入的请求在准入后复用首次获准的释放结果，`rpc-http.mjs` 管 HTTP 生命周期，`rpc-protocol.mjs` 管 HTTP 请求与回执格式，`bridge-rpc.mjs` 逐方法声明 access 与 requiresOpen，并在异步读取引用前后复核授权，`bridge-access.mjs` 管凭据及进程绑定，`event-subscriptions.mjs` 按活跃连接集合共用一个日志监听和心跳，关闭后不再发送，`client.mjs` 将 RPC 和订阅绑定到已核验地址，`event-stream-client.mjs` 管客户端订阅读取、背压和取消，打开回调和逐帧消费均受订阅者的取消信号约束 | `endpoint.json`、loopback HTTP、具名管道、scoped token 与祖先绑定。客户端和 daemon 通过 `version.mjs` 的桥指纹确认构建 |
| 桌面进程 | `main.mjs` 负责窗口创建、会话接入和应用退出，`window-controller.mjs` 管每个窗口的动作、转场、恢复及监听释放，`desktop-transport.mjs` 管连接核验、跨请求复用和失效，`ipc-contract.mjs` 持有独立的 IPC 通道、原生参数类型和六个窗口动作，`ipc-host.mjs` 在发布通道前一次核对原生处理器，调用时检查当前窗口主框架、解码参数并按 DesktopBridge 约束回执。`request-contract.mjs` 声明界面请求名和在线、回放分发，根据启用的路由检查转发函数。两张表保存注册时的函数和接收对象。`collaboration-session.mjs` 管合作选择、快照与增量顺序，`replay.mjs` 管回放文件、可见记录与模拟停止，`live-subscription.mjs` 管在线状态、重连和消费游标，`preload.mjs` 打包成沙箱所用的单文件 `preload.cjs` | 桌面 IPC 通道、协作请求权限、启动参数、在线订阅与离线回放、窗口几何和系统集成 |
| 界面投影 | `model.ts` 投影事件，目录顺序、消息、命令和到达时间在每批首次写入时复制。arrivals.ts 维护本地短期提示和淘汰上限。发布的集合、消息、命令记录与内容引用由只读类型保护。订阅与草稿各有 hook。use-task-composer.ts 持有编辑状态、提交锁及草稿请求身份。TaskDialog.tsx 持有弹窗控件、输入法和表单校验。task-dispatch.ts 按草稿原顺序编辑参与者，对当前目录过滤一次，决定可见选中状态、首位、可提交性、派发参数及首发恢复路径。NoteHeader.tsx 管连接、窗口操作与合作目录，`CollaborationCanvas.tsx` 管关系图，`MessageViews.tsx` 管消息预览与跨轮时间线，presentation.ts 生成有类型的翻页选择，use-detail-panel.ts 按当前合作隔离详情选择、正文读取与气泡，命令及文件按消息自身的合作 ID 和非空任务 ID 关联，`DetailPanel.tsx` 管面板。`main.tsx` 是生产 UI 读取 window.bridge 的唯一入口并组合每个渲染根的读取器，`renderer-reads.ts` 绑定引用和目录请求，`desktop-reads.mjs` 管桌面端读取期限和取消，`collaboration-session.mjs` 管会话退出，`App.tsx` 组合视图 | React renderer 读投影和偏好，通过 preload 发请求 |
| 合作领域 | `collaboration-events.mjs` 持有合作初始化、冷扫描事件范围和共享投影。开始事件保留配置、上游和未知扩展，结果字段由后续事件投影。review-events.mjs 管整轮评审关联、只读候选决定和反馈。Engine 私有结算入口处理任务结束和超时，取消受理后停止派评和结算。Engine 复核评审者、请求和任务，自行确定结算目标、代际和批准版本，artifact-events.mjs 管文件及批准版本。`engine.mjs` 管运行、准入及结算。`collaboration-cache.mjs` 保存驻留对象和各自的读取顺序。`collaboration-start.mjs` 拥有项目映射。两者均为引擎私有。get 按读取先后更新淘汰顺序，对外保留 accessed 日期，快照与停机沿用首次插入顺序。cachedCollaborationIds 只看驻留 ID。Engine.snapshot 交付分离的项目和合作副本，get 和 check 保留引擎内部实时身份。`planning.mjs`、`completion.mjs`、`agents.mjs` 定义领域规则 | task admission、幂等、预算、状态屏障、worker 名录、验收与 handoff |
| 执行 | `task-scheduler.mjs` 统一判定启动和超时资格，持有队列计时、容量、占用与写锁。`task-activity.mjs` 持有执行时钟、活动状态、样本及一次硬限恢复判定。排队、执行、静默和预算时长按进程内经过时间计算，队列和静默开始日期沿用系统时间。`task-observer.mjs` 仅引用其观察方法的类型并发布返回值。`participant-events.mjs` 在明确的非推断状态上结束旧静默区间，保留事件本身提供的计时。`task-output.mjs` 管输出批次，`worker-runtime.mjs` 定义 WorkerAdapter 的最小运行接口，持有 adapter 代际、启动结算和共用回收，`adapters/*` 对接供应方协议 | Engine 核对会话、任务和 epoch，运行槽将活动与观察者绑定在 turn 上。每次启动或硬限恢复先发布工作状态，首帧前头像等待。新尝试重置瞬时推断，保留该任务累计的间隔样本。收尾释放 turn，保留最近任务与可复用的 WorkerRuntime。`process.mjs` 启动并确认终止 worker。`process-transport.mjs` 持有三条管道的错误入口、UTF-8 分帧、8 MiB 单行限制和 JSON-RPC 结算。请求编码后登记，回包、超时和停止互斥结算。通知等待写入，原始观察帧和诊断副本不参与路由。启动失败或回收开始即撤下进程绑定，确认后释放资源。传输首因关闭写入和 stdout 帧分发 |
| 持久化 | `journal.mjs` 公开语义查询，EngineJournal 约束引擎的私有存储引用。`journal-index.mjs` 的 eventPageLimit 决定原始事件默认页长和上限。events RPC 把零作为缺省值，本地日志把零限制到一条。`event-envelope.mjs` 定义写入所有者、提交快照与 v2 信封，`journal-source.mjs` 校验字节、增量读取并修复未结束尾行，`journal-index.mjs` 将源行、缓存正文与路由字段绑定到同一事件，管理事务、数据库文件和确认损坏后的隔离重建。可选路由省略时只在索引中补 SQL NULL，状态事件仍依赖自身身份 | JSONL v2 事件信封和 cursor、blob/manifest/handoff、当前发布的交接路径、恢复候选、历史和命令分页 |
| 工具链 | `scripts/build*.mjs`、`package.mjs`、`install-local.ps1`、`install-paths.ps1`、`install-checkpoint.ps1`、`tests/`、`.github/workflows/verify.yml` | 构建记录绑定源、配方和生成文件。PowerShell 直接命令在参数声明中拒绝多余选项，安装根目录和截图路径拒绝裸开关。文件名以连字符开头时可用 `.\` 路径前缀或绝对路径。新包只交付 `src/bridge`，桌面经包导入映射加载这一目录，MCP 和 CLI 继续使用原入口。打包复核实际桥代码、生成文件和暂存摘要。安装在 Windows 互斥锁中验证副本。Engine.snapshot 以驻留详情覆盖目录，client 依据索引序号和快照游标识别未加载行，保留式关闭在服务端同步复核。prepare-install 以 client 的空闲判定、保留回执和服务槽检测为准，另行核实受检进程退出。配套版本由 `desktop-package.mjs` 核验。整目录切换及恢复由 `install-transaction.mjs` 持有，独立数据备份由 `install-snapshot.mjs` 负责。旧日检查点只用于中断核验，路径模块负责 Windows 路径验证。CI 用仓库内 ACP 夹具验证实际暂存包。`integration/shared.mjs` 持有四个 harness 安装器及说明更新脚本共用的配置快照和发布入口，并实现 Cursor 与 Kimi 共用的 JSON 计划 |
| 原生桌面验收 | `verify-ui.mjs` 持有回放、恢复和交接三个会话的验证与报告，`desktop-qa-input.mjs` 以会话为单位管理指针、坐标与截图回执，`native-input-qa.ps1` 执行输入和尺寸驱动。实际运行与依赖图都由 `source-files.mjs` 的 desktopInputScripts 解析输入和截图驱动。输入、窗口检查和独立截图共用 `window-target.ps1` 的物理坐标和窗口归属检查。inspect-compact-window 只向调用方提供的本次临时路径写入。desktop-qa-input 核实区域、尺寸、图片摘要并回收临时目录后交付附件。`desktop-qa-target.withDesktopQaTarget` 在五个直接执行的套件中按首次解析的工作树实际路径选择目标、在锁内初始化对应报告、向各阶段交付同一写入器并写入诊断，核对应用、版本、可执行文件及应用内渲染页。`runtime_inputs_sha256` 标记目标应用的包声明、运行描述、实际桥布局、桌面与界面构建、原生辅助程序、随包脚本、资产和样例。可执行文件独立核对文件身份及修订时间。`verifyDesktopQaWindow` 只向调用方交付同一会话的应用、页面及该页面的原生窗口句柄，窗口列表只用于失败诊断。桥函数通过 loadDesktopQaBridgeFunction 按目标、文件与名称加载。分页验收用 snapshotOutput 固定原端点，用发布收据限定备用端点可恢复的时机。`desktop-qa-fixture.mjs` 的 assertCloseRecorded 通过目标日志按合作查询关闭记录，连续关闭时还核实只写入一次 | Electron 将夹具坐标转换为物理像素。驱动回读光标并核对目标，已送达的按下和释放立即回报，验收进程只在按键仍由本次测试持有时补发释放。原生拖动统计只使用同一段历史追加的完整手势，失败仍保留实际轨迹 |

## 状态、配置、权限及日志

[服务、身份与运行环境](#服务身份与运行环境) · [合作、任务与预算](#合作任务与预算) · [文件、构建与版本](#文件构建与版本) · [历史、命令与正文](#历史命令与正文) · [便签会话与窗口](#便签会话与窗口) · [供应方与模型目录](#供应方与模型目录)

### 服务、身份与运行环境

| 概念 | 权威源 | 派生状态和约束 |
| --- | --- | --- |
| 桥服务生命周期 | `daemon.mjs` 拥有启动回滚、关闭模式与资源释放结算，Engine 负责关闭准入、派工排空和按合作归集的回收尝试 | 先建立关闭信号与释放通知，再打开 Journal。启动失败和正常关闭都按 Engine、模型目录、订阅、HTTP、Journal 的顺序释放已取得的资源。已准入的保留式关闭继续回收独立的空闲会话，并保留在途或失败会话的回收所有权。事件订阅管理 Journal 通知与心跳。loopback.mjs 为守护进程与 HTTP 夹具从 Fetch 兼容的回环动态范围选址 |
| 服务等待上限 | `client.mjs` 管旧服务释放和新服务启动，`prepare-install.mjs` 复核进程和管道释放 | 轮询用进程内单调时间。已有 RPC 的单次截止时间和挂起处理归调用方。服务在退出前仍持有管道时，安装预检继续阻止覆盖 |
| 本地管道连接错误 | `local-pipe.mjs` 统一区分缺席、占用和连接结果不确定 | `client.mjs` 以连接证据判断桥启动锁，`local-pipe.mjs` 验证桌面就绪应答。两类探测各自拥有超时、连接释放和未知错误的结算规则 |
| 异步诊断和不可否决通知 | `system-errors.mjs` 的 observeSafely 负责不可否决操作的同步异常与异步拒绝。引擎直接事件、适配器和 WorkerRuntime 将已经执行的监听结果交给 observeRejection，只接管迟到拒绝。Journal 发布、合作终态撤销、原生连接退出和 HTTP 审计使用同一规则。Journal 和派生索引把回滚、关闭的次生错误交给同一诊断入口，保留首次故障 | 本机验证脚本通过 verification-run 的 verificationError 生成报告，堆栈只按原有用途读取。普通引擎事件同步传播错误，清理通知不改变已确认退出。协议中断提示失败不会替代真实终止错误。适配器的直接监听者失败只记录固定代码，运行时监听由注入的诊断接收。释放资源前的凭据撤销不受其他终态观察者影响 |
| 可取消读取 | `rpc-http.mjs` 管请求正文读取与监听清理，`abortable-read.mjs` 供异步文件读取等操作共用中断等待 | HTTP 分发前合并关闭、凭据撤销和连接信号。已分发的正文引用读取合并 daemon 关闭和连接信号，并按方法规则复核授权。桌面会话指定自己的期限与关闭信号 |
| 本机身份 | `bridge-access.mjs` 管 owner 与 scoped 凭据。daemon 由 Journal 在创建端点暂存文件时申请 0600 模式，避免发布后再次按路径改写。WorkerRuntime 持有当前宿主的启动凭据与退休状态，Adapter 提供存活 PID、连接状态与可绑定资格，`process-tree.mjs` 证明原生祖先 | 绑定核对同一宿主、登记版本和启动凭据。作用域 RPC 每次读取 Engine.workerContext 提供的本轮任务 ID、运行和评审状态、跳数与深度。用户停止撤销合作内的 scoped 凭据。preload 暴露 UI 允许的调用，renderer 按传回状态控制显示 |
| 子进程环境 | `launch-environment.mjs` 按 Windows 的键名语义合并变量，输入覆盖项可请求删除，交给启动器的是字符串字典。桌面进程固定数据根，工作进程固定父 PID。Cursor 固定当前覆盖项与配置目录，恢复检查、目录缓存与任务进程据此选用同一配置。`worker-runtime.mjs` 提供任务身份和深度 | 桌面与 CLI 清除 Electron 的 Node 模式，守护进程保留。冒烟工具分别模拟新会话与继承凭据 |
| 服务配置 | `paths.mjs` 管服务位置，`config.mjs` 管调度配置，`runtime-descriptor.mjs` 管桌面运行描述、渲染文件布局和可执行文件选择，`agents.mjs` 从 worker 默认硬限表派生可选执行者、类型和成员判断。运行时可用性由发现和探测决定 | 构建、暂存、安装和启动共用桌面运行描述契约。安装预检按已核验的安装目录及当前 Node 进程生成配置。[配置示例](../architecture.md)由生产配置读取器和默认值测试核对。Engine 测试可注入调度参数与 adapter |
| 可观测性与重试 | Journal 记录真实任务和协议事件。daemon 记录本地运行错误及窗口启动诊断。Engine 核对硬限恢复和终止授权，任务活动模块过滤不完整的历史耗时样本，计算静默 P95 与硬限。任务结果服务记录回投诊断 | 任务活动模块统一限定静默推断、硬限判定和原生任务观察的有效窗口。恢复使用窗口内已提交的会话身份。进程启动登记先于任务活动发布，回收期间仍保留进程诊断和确认。ActivityHistory 从已提交样本恢复静默 P95，按每次监测惰性缓存，各次快照复制样本数组，日志不可写时停止派发，用户停止走独立控制渠道 |

### 合作、任务与预算

| 概念 | 权威源 | 派生状态和约束 |
| --- | --- | --- |
| 合作、任务、预算、验收和交付 | `events.jsonl`，经 `Journal.append` 刷盘并更新派生索引。索引与回执只看本次序列化的 JSON，Engine 同步投影、业务监听器和随后按序通知的 Journal 监听方各取独立快照。停止写入故障期间，Engine 持有本次运行已确认的终态事实 | Engine 和 renderer 共用 `collaboration-events.mjs` 的合作投影。SQLite 使用 `completion.mjs` 与 `task-events.mjs` 派生生命周期。目录先定页，再按最新停止记录投影页内代际和原因。详情重建和列表读取叠加 Engine 的本地终态，消息历史和订阅游标仍取自日志 |
| 参与者的状态与进度 | `participant-events.mjs` 持有加入、离开、状态、自报进度、不可用、会话与实际配置的投影 | Engine 和 renderer 共用。历史快照延续已报告进度与观测动作。空位置保留名字，只有加入事件能填回成员。presentation.ts 的 presentMembers 统一过滤空位置和已离开成员。消息图只会给成员表中没有对应位置的已知收发方补外部节点 |
| 创建和续接 | `collaboration-start.mjs` 绑定项目与工作区，维护注册与启动中的计数，固定参与者、上游身份及交接读取的生命期 | Engine 负责成员加入和窗口启动，`deliverables.mjs` 核对交接内容和工件版本。重放和注册读取同一项目表，快照不外借表中记录 |
| 派工入队 | `task.queued` 确认任务已入队，`message.sent` 记录原请求与可选恢复摘要。`task-admission.mjs` 持有既有派发身份、重复回执和摘要规则 | Engine 持有显式重试、执行选择和 epoch 规则，委托预算运行时判断 request 额度。同步准入在每次回调后复核代际，已入队的通知异常单独报告，准入计划和任务投影分别固定写范围。projectCollaborationEvent 统一写任务表，新提交的任务在通知前由 bindTaskDispatch 固定派工信息，projectTask 只把状态和扩展更新合并到原任务，入队时间、派工字段与任务自报独立持有。引擎就地应用更新，界面读取新快照。SQLite 提供任务存在性查询。实时 taskById 按原始类型和值匹配文本或历史数字，taskForEvent 兼容日志的历史键映射。assertAdmittedTask 按同一字段集核对任务与已提交计划，自动评审绑定评审后再核对引用，最后交给调度器 |
| 任务状态与报告 | `task-events.mjs` 定义生命周期和自报完成事件，`task-waiters.mjs` 结合调度结算解释等待结束并管理按任务分组的订阅，`completion.mjs` 从任务表判定整轮就绪，`events.jsonl` 持久化事实 | Engine 保留调度共享引用，renderer 共用不可变投影并按任务表计算汇总，SQLite 从同一状态事件恢复待处理任务 |
| Stop 与原生资源 | Engine 持有停止准入与回收，`completion.mjs` 持有停止时的后继代际计算和本机终态覆盖顺序，`terminal-state.mjs` 发布停止与取消并保存缺失的本地终态，目录页、热状态和冷恢复分别读取独立的回收结果。取消关停先合并日志、驻留和会话 ID。`#stopForShutdown` 在等回执前登记清理，仅读取失败的合作由关停入口直接回收剩余会话。保留关停先等在途交付和验收结算。参与者的 `session.bound` 投影提供恢复身份，adapter 持有当前协议会话，Windows Job Object 持有进程树 | 调度器按任务记录运行和待回收占用。只有 pump 取得调度占用后才能启动私有执行入口。会话派发与缓存回收查询同一占用。WorkerRuntime 统一返回原生终止错误，Engine 记录失败对象并保留容量及既有写锁。Cursor adapter 销毁时注销目录读取方，独占探针随任务回收，共用探针继续服务其余读取方。已提交的 artifact 可被验证，过期 epoch 无权提交 |
| 任务结果与回投 | `task-outcomes.mjs` 负责结果写入、配额诊断、失败结算和自动回投。成功请求只返回与该次正文和引用绑定的通知操作，Engine 在用量结算后才回投。TaskOutcomes.canPublish 同时核对代际、终态与引擎取消信号，派发和结果使用同一判定，进程确认回收后再释放取消中的写范围。排队、执行和重启共用失败入口 | `completion.mjs` 共用发布权限及回投告警投影。回投任务的持久成功或失败可恢复告警，兼容独立通知事件。同步停止撤销后续结果写入 |
| 已报告用量 | Engine 拥有当前执行尝试的最新用量更新。`usage-events.mjs` 分别结算已报告 token 与成本，并从 `usage.recorded` 累计零值和未知状态 | 非负安全整数 token 与非负有限费用按字段独立选择，同次尝试的有效终值优先。Engine 的预算判断和 renderer 的用量显示共用小计，旧快照在读取边界适配，原生事件保留供应方原始值 |
| 预算额度与冻结 | `budget.mjs` 持有字段约束、预设、额度判定和冻结投影。`budget-runtime.mjs` 持有实时准入、扩容回执、临时用量与冻结写入 | Engine 是预算运行时的唯一生产调用方，提供合作读取、授权和事件写入。MCP schema 与服务共用字段元数据。临时用量在持久投影、停止或发布失败时解除，扩容回执读取发布后的当前合作 |
| 任务文本与原生批次 | `TaskOutput` 管理当前任务的文本片段、UTF-8 字节数、原生帧数与定时器。Engine 提供 epoch 有效性、持久写入和失败处理 | 达到阈值或定时发布时合并文本。原生批次先发布，写完后重新确认任务有效性，再提交正文引用 |

### 文件、构建与版本

| 概念 | 权威源 | 派生状态和约束 |
| --- | --- | --- |
| 原生辅助程序清单 | `native-helpers.mjs` 持有 jobhost 和 window-input 的目录与清单定义，[编译脚本](../../scripts/build-native.mjs)从该定义生成 nativeBuildInputs，按清单读入源码并发布已完成的 exe 和清单。测试替身只覆盖 Win32 调用部分 | bridge 消费 jobhost，桌面消费 window-input。workerEnvironment 向 native/jobhost.cs 注入父进程号。宿主逐项转义参数，挂起创建工作进程，加入作业后恢复执行并转交标准流和退出码。作业句柄由宿主独占，关闭时一起清理已加入作业的后代。打开父进程句柄后与加入作业后分别检查父进程。工作进程恢复后，由宿主同时等待父进程和工作进程，二者同时结束时以父进程退出为先。父进程退出返回 73，无法恢复工作线程返回 71，等待或读取工作进程退出状态失败返回 70。只有已确认结束且取得退出码时才透传退出码。Electron 交付原生句柄、物理起点、阈值和主进程号。辅助程序核实窗口归属，仅在成功移动后发送 moved 或增加统计。原生失效交回 window-drag 的回退路径。`version.mjs` 把 jobhost 清单原文纳入桥指纹，window-input 由桌面验收覆盖。`build-native.mjs` 按编译配置和源码查找缓存，复用前核验二进制摘要。Windows 旧版编译器独立构建的时间戳与模块标识可能不同。应比较同一次构建的源码和暂存包指纹。跨构建切换先查客户端快照，再由引擎复核。排队、运行和重试中均拒绝保留式重载 |
| 同目录文件发布 | `file-publication.mjs` 独占创建、刷新和替换同级暂存文件。按句柄与路径的卷、文件号、链接数和已写大小核对候选，固定名称或有回调的提交额外比较字节，清理遵循同一归属 | Journal、窗口配置、原生及 CLI 能力清单、集成文件替换统一调用；写锁与资产目录身份由 asset-publication.mjs 统一交给能力清单、应用图标和打包程序。图标渲染同时持有读源时的目录身份，首次清单提交独占创建缺失目录 |
| 生成资源 | `runtime-descriptor.applicationAssets` 声明主图标、源图及能力文件。`asset-publication.mjs` 持有资产锁和暂存名，复制前后核对源目录与候选中的实际内容。生成的安装包必须有非空 PNG 与 ICO，尚未探测的工作树可无能力清单。`publish-cli-capabilities.mjs` 仅在用户数据目录合并本机验证记录。随包清单只描述协议 | 图标中断或回滚失败时保留 `outputs/app-icon.incomplete`。生成器只接管普通、空且只有一个名字的旧标记。遇到其他形态需先查清来源。完整运行 `npm run generate:icon` 可恢复中断，打包在读取前后都复核标记。Windows 提取独立应用的图标时，extract-icons.ps1 独占 assets/icons/.extraction.pending 的文件句柄，核对空文件和链接数，全部成功后按句柄标记删除。失败后仍须完整刷新，打包程序在此期间拒绝不完整缓存。 |
| 发布的运行时文件 | `build-stamp.mjs` 持有桌面源码与输出位置、直接复制的运行时文件清单和构建摘要。`staged-runtime-imports.mjs` 负责按发布位置核对静态导入 | 构建与架构检查共用导入规则。打包从同一清单复制文件，逐项对照构建摘要。桌面模块经 `#bridge` 读取桥，preload 单独打为沙箱脚本 |
| 内容寻址正文 | `content-blobs.mjs` 定义正文目录、SHA-256 命名、发布与解码前的字节校验 | Journal 从发布入口生成引用，界面、桥服务与回放读取前均用 isContentPath 核对可用文本路径。无效输入在线拒绝，回放按缺件处理。实时读取归 `readBridgeReference`。整库迁移仍以当前库根为准，普通摘要文件复核目录和文件身份，旧目录和链接核对实际目标。库外路径须有同名交接，桥端 `readRef` 在读取前和交付前核对作用域与授权，正文用同一次读取的字节校验。离线回放复用标准目录的摘要识别与字节校验。重新写入原内容可通过原子发布修复损坏副本 |

### 历史、命令与正文

| 概念 | 权威源 | 派生状态和约束 |
| --- | --- | --- |
| 界面消息及到达提示 | `message-events.mjs` 持有消息可见规则，旧回投参照当前合作的任务投影。`model.ts` 保留事件编号与日志序号。消息气泡、关系图、详情和时间线按日志序号区分记录。`arrivals.ts` 按原始事件编号记录渲染进程内的接收时刻，管理提示新鲜度与保留数量，头像时长取 tokens.css 的 --avatar-event | renderer 和桌面历史共用可见规则。presentation.ts 的 journalTime 只读取时间文本，journalTimestamp 为消息时间线、详情和交接提示生成本地时间与有效属性。Journal 按当前合作的索引扫描到一页可见消息和一个探测项，再返回页首尾及续页状态。隐藏消息推进事件游标，界面到达状态只记录可见消息及已有提示事件。原始历史与订阅继续读取原事件 |
| 界面正文读取 | `content-references.ts` 根据事件前缀与全文 UTF-8 字节数判断是否需要读附件，用 isReadableReference 核准路径与可选文本摘要，在单个读取器内按版本合并在途读取并统一结果。referenceView 统一决定正文、缺失、失败和读取动作。messageBodyText 为详情与两种预览提供相同的复制资格和失败提示。`use-renderer-reads.ts` 给同一个渲染根的预览、详情与选项组件提供稳定的读取接口。`content-references.ts`的 createDetailReads 按面板代次隔离详情选区，预览持有当前消息引用的结果 | 详情独立反馈读取和重试状态。复制使用完整内联正文或已取得的附件正文，非文本消息的展示文本不能替代原文，真实空正文允许复制，所需附件等待、失败或缺失时禁用。未提供可读路径时同时禁用重试。显示用的占位文案与可复制正文分别取值 |
| 大内容与交接 | SHA-256 blob、每合作 manifest / handoff 文件、事件保留引用 | 完整文件身份由 `artifact-events.mjs` 的 isContentIdentity 判定，isContentPath 在访问前检查路径。无效路径仍参与整轮验收，`artifact-files.mjs` 在同一文件句柄检查版本、取消与释放，工件分块计算摘要，交接读取完整字节，`deliverables.mjs` 管路径权限、完整性和格式。`artifact-operations.mjs` 管交付与验收的等待、读取、发布和结算。同一提交按发布顺序排队，队尾失效时重查未发布项。交付序号只在当前合作的内存队列中有效。Engine 管交接准入与当前引用，事件模块负责交付、验收及终态投影 |
| 任务命令 | `command-events.mjs` 定义共享事件、标识、开始时间、开始序号及可继承字段的来源区间。`task-commands.mjs` 持有任务内命令状态和有界输出片段。Engine 从合并后的输出派生摘要和内容引用。`journal-index.mjs` 按命令最新序号定页，再为页内稀疏记录读取同次执行的字段来源。renderer 在 `command-pages.ts` 持有命令写入、在途读容量及已提交页。`command-presentation.ts` 按任务归属、合作终态和重试序号选出每个参与者最近的活动命令。详情沿用相同规则，已失效的未结算行只显示最后一次观测时长。collaboration-feed 管单次查询、重试、更新缓冲与取消，向视图发布只读快照。useDesktopActions 管可按身份撤回的操作提示 | 合作、任务和一次归一后的命令标识组成共享命令键。SQLite 对可能同形的任务键在分组和分页之前核对正文原值，普通任务继续按索引查找。SQLite 分组和稀疏字段查询用 commandIndexKey 保留完整文本。记录中无法文本化的对象使用带类型的 JSON 标识，实时工具输入和证据仍由 commandIdentity 严格判定。命令状态及分页成员取决于最新事件，字段按实际观测序号合并。冷读字段与原始事件分开返回。显式开始只从原字段或事件时间提取文本，缺少时间仍保留开始序号。页内按文本事件号索引证据，碰到同形编号就在该记录之前分段，旧页沿用排他边界。命令、参与者动作与历史消息可以是结构化值，`presentation.ts` 的 journalText 负责转成展示文本，日志保留原值。projection.d.ts 定义共享目录页和命令页，索引在交出事件前保存下一页游标。同序号由落盘行提供显式字段。当前事件自己的字段不被先前载荷或继承值覆盖。最新显式开始序号划分同一标识的多次执行，只有时间的旧桥沿用原时间证据。重连刷新已提交游标，详情切换后取消旧请求 |
| 任务归属与等待 | Journal 的 SQLite 索引持有任务归属。每个合作持有已投影的任务对象，`task-events.mjs` 定义按 ID 读写任务的规则 | Engine 经归属索引定位合作，调度器持有同一任务对象。等待按任务 ID 归集，复用终态和调度结算。RPC 取消等待只释放本次请求 |
| 离线回放 | `replay.mjs` 按来源读取 JSONL。显式文件保留记录路径。内置样例入口由 runtime-descriptor.replayBundle 声明，readBundledIndex 按所在应用定位附件。打包、设计和桌面回放验收共用 scripts/bundled-replay，按事件选择交付、交接与命令输出。打包仅写经验证的内容，在候选目录再核对摘要。普通模式展示全部，QA 从前八条起步。每次回放冻结自有记录，快照独立成表 | 生成器在工作树内持有独立写锁，先写说明与交接，事件清单最后发布。仅 QA 可推进，模拟停止前先发送待处理批次，与实时停止共用代际规则和事件头构造。录制文件不写回，命令与消息共用回放事件流。离线内容仍经桌面读取服务核验 |

### 便签会话与窗口

| 概念 | 权威源 | 派生状态和约束 |
| --- | --- | --- |
| 桌面桥连接 | `desktop-transport.mjs` 在创建时固定运行清单的 Node 路径，由 `launch-environment.mjs` 的 daemonLaunch 选定桥的命令和环境，宿主进程保持原值。按方法与入参配对发出调用，保留当前端点的核验结果。新请求等正在进行的核验，当前订阅结束或验证失败后不再复用原端点 | 已发送的请求独立结算，取消的请求拿到迟到连接也不发出。桥客户端统一负责进程探测和连接绑定 |
| 桌面读取 | `desktop-reads.mjs` 管命令、CLI 可用性、模型目录、正文及已核验文件。desktop-replies.mjs 按请求任务、发起读取的详情归属和页内一致性核对命令页及继承来源。旧调用或旧事件可缺合作。详情归属只留在桌面，桥独立查找任务所属合作。桌面按目标代理和界面选项核对模型目录。只有回放的缺失附件能以 null 返回。历史请求有独立等待凭据 | 命令只保留最新页，模型按 ID 取消，正文可并行。窗口关闭取消可用性查询，已发出的控制请求独立结算。超时或关闭均释放等待，完成后解除期限监听。文件在最后一次异步等待后同步复核版本，交给系统后的结果独立结算 |
| 桌面快照刷新 | `collaboration-session.mjs` 持有当前刷新和已提交视图 | renderer 快照调用共享在途刷新，重连为刚核验的连接发起刷新。选择和翻页仍按独立请求结算，事件订阅从原消费游标恢复。每条流在断开时撤销回调并释放本次等待，当前页面读取由会话继续持有 |
| 原生窗口尺寸与形状 | `window-geometry.mjs` 持有尺寸限制、尺寸读回、裁剪区域缓存、回退和窗口可用状态。便签恢复后，控制器只在内存中保留请求和读回的宽高差异。保存位置照取真实坐标，未被用户改变的尺寸使用已确认的逻辑目标，避免高 DPI 取整累积。正常、悬浮与停靠使用同一提交入口 | 窗口控制器响应最小化、隐藏与恢复，并按确认结果发布。被中断的转场等待恢复后回退到已确认几何。DPI 变化仍复用同一裁剪规则 |
| 窗口关闭 | `collaboration-session.mjs` 在等待桥端 `uiClosed` 前关闭会话，停止转发新界面请求并取消在途交付文件查询。已发出的协作请求继续由桥端结算 | `main.mjs` 用会话关闭状态阻止剪贴板和打开交付文件。原生销毁也结束会话，控制器用同一信号停止手势和计时器并解除屏幕、电源及窗口监听。几何控制器在写入、重试和回退时读取该状态。原生退出共用一次回执等待，1.5 秒期限涵盖桥连接等待与 RPC |
| 便签启动与交接 | `local-pipe.mjs` 根据主进程提供的窗口状态应答就绪，握手两端共用 500 毫秒期限。Electron 持有单实例锁，`ui-launcher.mjs` 持有桥端共享启动请求与截止时间 | 正在关闭的窗口继续占用原管道，直到释放。桥确认管道缺席后才启动接任者。候选在旧管道先于单实例锁释放的间隙退出 0 时，可在同一截止时间内补启动一次。协作关闭从等待启动的候选中排除。daemon 释放资源时取消桥端等待 |
| 桌面历史位置 | `collaboration-session.mjs` 提交成功快照对应的合作、消息返回栈及索引位置，`history-paging.mjs` 声明默认页大小、允许零的读取位置和递增的正整数事件序号，按 lastEventSequence 和 eventsAfter 处理回放及订阅的位置。nextEventSequence 限定日志追加、检查点恢复和回放停止可分配的连续位置。isHistoryPage 核对消息与命令页的数量、次序、排他游标、首尾和续页条件 | 消息页与合作索引分别持有当前读取，共用取消与五秒期限。命令首页按可见成员同时更新翻页状态与位置，短页不从更早的缓存补位。实时消息挤出旧行时，renderer 以仍可见的首条消息提供最新页的翻页边界。主进程核对边界属于当前合作和最新页，再使用原存储查询。在线 renderer 使用已提交选择，重连、刷新和增量沿用当前视图。自动导航失败使用既有错误提示 |
| 草稿执行选项 | `use-task-composer.ts` 持有已选模型和强度，`ExecutionSettings.tsx` 负责按 agent 与工作区查询、撤销和重试 | execution-choices.ts 保留最后成功的型号列表，仅使用当前已确认的强度。目录缺少原型号时保留该选项，缺少原强度时显示禁选值。只有用户编辑更新草稿 |
| 桌面宿主 | `main.mjs` 持有单实例锁、就绪管道与当前窗口，窗口控制器和会话共用取消信号 | 活动窗口关闭时限时通知桥，原生销毁会终止会话。初始化或页面加载失败关闭资源并退出 1，已关闭窗口的迟到加载错误不再报告 |
| 桌面在线状态 | `event-stream-protocol.mjs` 定义心跳和读等待期限，`event-stream-client.mjs` 管 HTTP 订阅期限与结束，`collaboration-session.mjs` 管离线与重连 | 在线状态从 HTTP 成功响应开始。慢消费者按既有背压处理，显式取消释放响应。HTTP、CLI 和窗口输入助手共用 `line-framing.mjs` 按换行提交的增量分帧，解码、尾行和消息协议由各传输入口校验 |
| 合作历史列表刷新 | `collaboration-session.mjs` 用 `completion.mjs` 的状态事件投影判定刷新 | 选中与未选中的合作共用状态含义，刷新沿用已提交列表位置 |
| renderer 历史页 | 桥快照提供合作状态，Journal 提供当前合作的消息页。`collaboration-feed.ts` 在订阅取得清理函数后派发早到事件，用详情和历史页恢复无目录快照，纯事件输入继续逐条投影。`collaboration-session.mjs` 持有所选详情，`history-directory.mjs` 持有当前目录、偏移和两类读取的提交顺序 | 同一 daemon 按实际读取顺序提交相同偏移的目录。桥和桌面共用 `history-paging.mjs` 的选择规则。带 `directory_read` 的快照在省略 ID 时选择当前偏移的首项，旧版无标记的有效详情及显式页外选择保留。目录和详情先由 `desktop-replies.mjs` 核对已有的展示、生命周期和清理字段，详情另核对任务、成员、交付与评审等集合。保留旧标量标识和缺少代际的记录。已确认的空页收到更新的非空目录，或目录发现所选合作有更新的生命周期或清理结果时，桌面重新读取完整详情。目录摘要本身不能激活控制操作。历史页和实时增量共用可见性规则，消息翻页沿用当前业务快照和全局游标 |
| UI 样式和偏好 | `tokens.css` 共用视觉 token，`window.mjs` 定义窗口尺寸、阈值、手势选屏、形态类型和停靠显示器的回退规则。几何模块持有原生限制快照、裁切、取整修正和回退，最终确认后同步通知。`window-presentation.mjs` 持有已确认的形态及停靠屏身份，`window-profile.mjs` 管 `window.json`。`window-drag.mjs` 管一次手势和采样计时器，只有原生释放允许页面在日期和实际经过时间均有效的 300 毫秒内补取一次回执，独占 `native-drag-monitor.mjs`。后者持有原生拖动接管标志，读取至标准输出关闭后再处理延期取消 | `window-controller.mjs` 持有转场编号并统一生成窗口展示快照。历史、启动和窗口更新复用这份快照，renderer 按编号播放动画。偏好模块复用已确认的相同文件字节，变化、迁移和修复沿用原子发布。停靠屏身份只在运行时使用。renderer 偏好用 localStorage。头像预览复用同一组件与 token，构建仅替换 outputs/avatar-preview/index.html，阶段截图复核预览目录及首页版本，与同一目录里的桌面报告分别由对应验收脚本发布 |
| 窗口几何确认 | `window-geometry.mjs` 管原生写入、回读和回退。`window-controller.mjs` 保留转场失败前的已确认恢复快照 | 每步写入均核对窗口生命周期和当前修订。最终修订复核后同步保存实际边界并发布同一模式快照。回退以该次回退的修订确认。回退失败时，后续位置计算用快照和当前拓扑，恢复确认后才更新偏好。边界允许 DIP 取整，尺寸限制与可缩放状态按原生回读精确比较 |

### 供应方与模型目录

| 概念 | 权威源 | 派生状态和约束 |
| --- | --- | --- |
| 适配器能力与启动 | `agents.mjs` 按 WorkerKind 穷举默认能力，统一原生会话 ID 格式判断。`adapters/base.mjs` 为每实例取得副本，工厂按已验证的指纹开放启动。Google ACP 保留动态协商 | `capability-report.mjs` 从同一默认值投影四端清单。使用量缺省按报告格式写 native_tokens。DSH 的恢复身份提示只在 `acp-session.mjs` 发起，Kimi 的模式协商只在 `acp.mjs` 完成会话确认后发起 |
| CLI 能力和模型目录 | `discover.mjs` 管路径、发现和覆盖路径，pinLaunchSpec 统一冻结工厂、目录与诊断使用的可用入口。`fifo-map.mjs` 按首次插入顺序淘汰目录结果、入口指纹和界面到达时间，容量与有效期由各自所有者决定。`probed.mjs` 管安装版本证据、持久指纹与能力清单，`publish-cli-capabilities.mjs` 负责清单提交，在资产锁内和安装指纹复核之后都检查来源。执行探针绑定工作区与原始回执，离线汇总绑定事件目录、适配器结论和已有工作区。历史帧只提供观察样本。`model-catalog-source.mjs` 按读者核验入口、用与缓存键相同的启动参数按安装版本启动原生探针。`src/model-catalog.d.ts` 提供原生探针结果和桌面选项的公共契约。`execution-options.mjs` 持有只读结果缓存、共享探针、未确认清理记录与有界队列 | 协作工作目录统一决定 CLI 覆盖路径，发现、能力验证、自动路由和启动使用同一入口。离线脚本共用探针工作目录。缓存和在途共享绑定启动文件、实际入口与相邻安装清单的版本。旧探针保留清理职责直到进程退出。同键查询遇到回收失败时先共用重试，再复核缓存。桌面 `use-debounced-read.ts` 管理模型目录与草稿可用性的延时、撤销和当前读取结果。草稿可用性绑定当前草稿和目录，模型选项绑定 agent、目录、模型选择及重试 |
| 原生消息分发 | `process-transport.mjs` 按方法和 ID 分离对方请求、通知、本地待答及原始诊断 | 适配器只能由通知或已匹配的应答推进会话和回合，请求交给各自的权限与应答策略。监听器各自观察副本 |
| 原生列表和会话恢复 | `rpc-pages.mjs` 管 RPC 游标推进和循环检测。`codex-models.mjs` 统一提供执行和目录使用的型号、强度和默认标记，`acp-session.mjs` 管查找和恢复，`acp-profile.mjs` 管初始化与恢复能力，`acp-configuration.mjs` 管配置及按响应帧绑定的会话 ID | Codex 执行 adapter 和目录读取共用模型列表。ACP 执行与目录探针共用按帧更新的配置视图，模型目录和设置方式由当前选项决定。命中保存的会话时停止翻页，由原生会话确认或进程退出结算恢复身份。从发出原生恢复请求起才认可同会话更新，确认期限仍为 3 秒 |
| 模型目录结果的入口归属 | `execution-options.mjs` 按工作目录、CLI 入口和已知安装版本共享探针与结果。完成后按进程内经过时间判断有效期 | 动态读取在等待后重新发现入口、在返回前核对入口。显式传入启动规格的执行方使用该规格。两类读取可共享同一实际探针和清理 |
| Cursor 型号与强度 | `cursor-models.mjs` 持有原生目录解析、精确型号识别和执行型号解析 | 模型目录、执行 adapter 和桌面表单共用该契约。每个模型族的强度列表去重，保留 CLI 公布的所有精确变体 ID |
| Codex 轮次配置 | `codex.mjs` 持有收到原生回执时生效的会话模型。`codex-turn.mjs` 确认轮次身份 | 配置读取完整目录，发送时同步核对针对当前会话模型的已选组合。参数和执行事件共用该轮快照，实际使用的原生参数与请求分开记录 |
| Codex 原生轮次 | `codex-turn.mjs` 匹配线程与确认的轮次 ID。执行 adapter 持有已确认的活动轮次，createCodexOutput 解释本轮命令、文本和用量 | 执行 adapter 与协议探针共用开始和完成等待。首个匹配完成通知结束任务输出，协议探针另外记录未筛选的原始帧 |
| ACP 原生任务 | `acp.mjs` 持有已验证的会话和当前任务窗口。`process-transport.mjs` 按响应帧结算请求 | acp-session.mjs 先按期望 ID 验证更新，再把同一会话的配置交给配置视图，恢复回放不向 Google 任务发送。配置变更与任务互斥。只有当前窗口的更新及同会话审批进入任务。提示发出时固定审批和取消使用的身份。配置按响应和同会话通知的实际顺序更新，派工前核对所有显式设置。回收仍由进程所有者确认，任务边界使用对应的 prompt 响应 |
| Cursor 短进程任务 | `cursor.mjs` 与 Codex 共用 `base.mjs` 的 VerifiedSelection 持有最近验证成功的配置，启动时固定本轮参数。Cursor 管理全部并发目录读取与失败的回收句柄。批量模型选择由 `cursor-models.mjs` 解释目录。`cursor-turn.mjs` 内 createCursorOutput 管会话证据和输出，launchCursorTurn 管一次性进程结算 | 回执复用本轮实际发送的参数，在核验会话后发布。首个合法最终帧关停输出和绑定，进程正常退出后才返回结果。WorkerRuntime 保留物理资源供回收 |

## 有意并存的技术方案

- `json-object.mjs` 检查已解码值的对象形状，接受 `{}`，排除 `null`、数组与原始值，供领域、协议、配置与集成共用。各边界继续定义字段、缺省值与错误。同模块的 isJournalKey 保留旧日志中的有限数值、布尔值和文本键。任务查询、等待与实时命令只接受 task-events.mjs 的 isTaskId 认可的有限数值或文本，按原值区分。Engine.resolveTask 在入队索引对应的合作内核对编号，RPC 的 check、wait、taskEvents 共用这个归属。旧任务载荷的 collab_id 不决定权限或分页。ScheduledTask 的编号仍为字符串。文件批准和历史页共用 artifact-events.mjs 的审核检查，按原值和类型匹配。模型目录与窗口偏好用同一模块的 freezeJson 迭代冻结有明确所有权的快照。
- HTTP RPC 让桌面和脚本访问本地桥，MCP 封装 harness 工具入口。直接运行 mcp.mjs 时按连接获取身份、筛选工具及绑定标准输入，凭据仅由 RPC 闭包持有。NDJSON 负责可续读的订阅。
- ACP、Codex app-server 和各 CLI 的 JSONL 是供应方协议，adapter 屏蔽差异。测试夹具复用同一进程容器。tests/fixtures/fake-cli.mjs 提供目录探测需要的入口路径和每次独立的启动配置。模拟宿主崩溃用 tests/fixtures/fake-parent.mjs。这两个入口被测试或验收脚本导入时不会启动工作进程。协作工作目录只交给待运行的程序。
- JSONL 定义耐久事实，SQLite 提供按页读取与恢复索引。check-architecture 将正式代码对 node:sqlite 的直接依赖限定在 journal-index 和脚本的 output-lock，测试可构造独立数据库。renderer 重放供离线验收，正常路径使用线上 snapshot 与增量事件。
- React 和 Electron 分别呈现视图与操作主机资源。Windows Job Object 和窗口输入 C# helper 分属执行安全与 UI 输入。
- Codex 安装器用锁定的 @decimalturn/toml-patch 处理 TOML，先核对候选设置再发布。DSH 读取 harness 自带的 YAML，Cursor 与 Kimi 共用 JSON 计划。旧 Grix 配置迁移规则仍有调用方。早期演示制品可以用 `node scripts/verify-web-demo.mjs <离线目录>` 验收。图标、演示截图和内置回放共用 `generated-files.publishGeneratedFiles`，先同步全部候选，再按依赖顺序替换，逐项核对已发布文件和待替换目标。调用方负责独占输出及标识中断，消费演示截图前要读验收报告。外部演示在等待独占锁前由 pinWorkspace 记住实际目录，主页版本检查独立进行。写报告、成对替换和回滚共用目录检查，临时文件的创建、提交与失败清理由 publishFile 复核同一目标。PublicationCheck 将构建、配置和验收的发布钩子限定为同步函数。设计和头像预览用 browser-run.seekAnimationFrame 确认暂停后取帧。浏览器和桌面验收由 browser-run.saveScreenshot 采集，verification-run 的 writer.attachment 按本轮报告的最新回执发布 PNG 与 JSON。回放验证仅接收附件入口。故障诊断由 desktop-qa-report 限时采集，按本次回执判断文件是否可用。
- 首次安装和验收批次留有历史报告。当前维护入口是 `integration/*/install.mjs`、对应 smoke、`npm run probe` 和现行 UI 专项。

当前版本的选择和验证入口见[5.0.0 变更记录](v5.md)。

## 验收证据与范围

| 验收项 | 可复查证据 |
| --- | --- |
| 核心概念的权威来源和模块公开接口 | 本页的生产入口与状态所有权表。Engine 走 Journal 语义接口，SQLite 与日志的文件资源由 Journal 独占并统一释放。执行规则、协议和窗口形态分别有独立入口 |
| 同一语义的实现与旧调用方 | [变更记录](v5.md)列出迁移边界与兼容条件。本页并存清单说明不同协议、运行环境和数据投影的职责 |
| 依赖方向和循环 | `npm run check:architecture -- --graph` 输出当前静态导入图，CI 分别检查运行时子图和包含类型边的完整图，拒绝循环和关键的越界导入。`dependency-graph.mjs` 复用两张图的反向边，`--affected` 查询沿边追踪调用者，运行时路径优先。`--graph-json` 为分析工具输出完整的内部依赖表和已知的测试路径线索，保留路径中的逗号与空格。测试路径匹配只进 `pathHints`。针对运行子图中有环的各强连通分量，以及完整图中含内部类型边的各强连通分量分别给一条实际循环路径。`check-architecture.mjs` 的 `privateModuleRules` 分开登记私有模块的运行时与额外类型调用方，校验每项授权仍有对应的直接依赖。运行库与 preload 可以供入口调用，反向导入命令行脚本由构建和 CI 共同检查。构建也会拒绝发布布局中无法解析的静态运行时导入 |
| 领域规则的宿主独立性与修改范围 | 浏览器可用领域模块为纯依赖。模型目录、CLI 协议、持久化索引和原生窗口由各自的入口组合。架构检查与专项测试覆盖这些边界 |
| 覆盖安装的桥指纹 | .github/workflows/verify.yml 在 PR 和连续推送的基线上用 Git 检查消失的 src/bridge/**/*.mjs 路径，重命名同样视为旧路径残留。未知安装文件和中断恢复仍由安装流程处理 |
| 关键行为和数据兼容 | Windows CI 执行构建、测试和打包。桌面验证使用隔离的合成历史，覆盖索引重建、原生进程及故障注入 |
| 外部契约与设备 | 实体多屏和供应方真实会话需要另行验证，离线测试不能提供这两项结果 |

`npm run verify:design` 验证历史消息和文件列表刷新时的行位置、焦点和操作身份。它用同版本完整 Chromium 检查布局与截图，独立 headless shell 页面检查紧凑窗口键盘、指针捕获、取消与错误提示。两者由 `npm run prepare:chromium` 准备。设计输入只含渲染产物、内置回放实际引用的文件与主图标。桌面目标指纹另外覆盖所选应用的整个样例目录，以便识别已安装目录变化。按 `outputs/ui-design/report.json` 的 ok、输入摘要、截图清单和图片摘要核对同一次运行，图片文件存在本身不表明检查通过。desktop-qa-design 将测试桥注入独立页面。每次订阅单独注销，当前消息按发送开始时的名单投递。tests/fixtures/desktop-subscriptions.mjs 以同一契约复核测试桥和实际生成的 preload。

构建暂存包后，`npm run verify:paging -- --app ./release/AgentsBridge-v2/app`、`npm run verify:ui -- --app ./release/AgentsBridge-v2/app`、`node scripts/verify-resilience-ui.mjs --app ./release/AgentsBridge-v2/app`、`node scripts/verify-avatar-app.mjs --app ./release/AgentsBridge-v2/app` 和 `node scripts/verify-ui-live.mjs --app ./release/AgentsBridge-v2/app` 共用目标核验。头像沿用 app-verification.json，其余套件使用 report.json。省略参数时验收开发构建，`--installed [executable]` 指定已安装目标。`desktop-qa-target.mjs` 统一解析应用、Electron 和桥模块路径，确定目标后立即按套件和模式登记本次报告。`desktop-qa-replay.mjs` 负责回放启动参数和单窗口头像与韧性验证。`desktop-qa-history.mjs` 按目标桥的事件格式生成分页历史。`fixture-events.mjs` 统一 JSONL 字节格式。临时回放和分页历史由 writeFixtureEvents 在序列化前后确认目录身份，再独占新建文件。`make-replay.mjs` 只取 fixtureEventLines 的内容，连同交付及交接文件一起发布，无需加载桌面请求。正文故障夹具只持有本次桥在选定目录新建并校验过的正文，损坏、修复和删除均先复核该版本。分页的历史与实时文件共用 writeDelivery，草稿目录由 createDraftWorkspace 创建，enableDsh 在该目录独占建立相对路径占位文件。`desktop-qa-layout.mjs` 负责原生与渲染尺寸、节点、历史选择器和色彩对比。`desktop-qa-motion.mjs` 负责过渡、窗口调用次数和空闲 CPU 测量。头像只比较前后都存在的进程，便签计入采样期间新建的进程。桌面验收经 `desktop-qa-report.mjs` 合并 Playwright 已保留的首屏异常和持续到关闭的错误流，按消息和堆栈核对交界处的重叠部分。各入口在关闭后综合断言、渲染器和清理错误，成功前重新检查所选应用，报告写入提交前再检查一次。独立引用预览只运行内存中已编译的样例，没有应用构建目标。验收运行时使用目标桥内的模块，旧安装的 v2 回放夹具由同一入口生成。架构检查沿五个入口的运行依赖追踪辅助脚本。目标解析器能按已选择的路径加载应用。运行在 Electron 内的关闭和几何验证回调可用 getBuiltinModule 读取各自登记的文件或模块接口，调用名和目标必须能静态识别。分页与自动启动核对目标桥指纹和实际 daemon 的应答。通过报告记录实际运行时和 renderer 来源。完整回放记录各窗口来源，自动启动验收另记录合作、启动请求和进程退出。verify-ui-live.mjs 为初次启动、关闭后重开和交接后的窗口分别绑定页面，沿用同一次运行的报告，在最后一个窗口关闭后才登记两项耗时。`desktop-qa-cdp.mjs` 从本次候选进程的回环监听发出一次可取消的 HTTP 版本请求，验证 Chromium 浏览器端点，并在连接前再次核对端口归属。自动启动验收收尾先撤销 launcher 的启动许可，再用共享进程终止入口清理已登记的宿主。Windows 未确认进程树终止时独立记录清理错误。

`desktop-qa-interaction.mjs` 为同一原生窗口保留输入轨迹，重载时只更换文档内的监听和订阅。`desktop-qa-fixture.mjs` 中的 withDesktopProbe 先停用探针再释放句柄。withNativeProbe 将钩子恢复动作留在 Electron 主进程，安装中断、等待超时和场景断言失败都能触发恢复。动画计数和 `desktop-qa-geometry.mjs` 的窗口验收共用此入口。恢复时保留继承关系和自有属性描述符，screen 等转发写入的对象用原始可写值恢复。剪贴板和 shell 由单窗口验收进程隔离到原生窗口关闭，单次点击只接受本次授权的回执。

分页验收用 `desktop-qa-catalog.mjs` 在桥启动前配置离线模型来源。模型选择、思考强度、工作区重试和追加草稿的检查按需创建目录，沿用 `desktop-qa-history.mjs` 固定的目录身份。该历史模块的 requestCollaborationSelection 等待 IPC 回执，selectPagingHistory 通过下拉框切换并核对选中项和标题。并发快照需要在同一次页面执行中提交查询与选择，保留组合操作。

desktop-qa-snapshots 只截获选中 WebContents 的首个主帧启动快照，之后立即回到宿主的真实 IPC 路由。desktop-qa-close 用真实文件流暂停在首字节，核对会话取消、文件描述符关闭、第二次读取、窗口几何、就绪管道与关闭回执。先退出观察，再由验收服务器放行关闭回执。

通过验收目标加载的守护进程在检查端只读暴露引擎和日志。同步拦截使用 `withFixtureCall` 管理接收者、签名和还原。已提交的命令页与窗口关闭分别由 `desktop-qa-http.mjs` 的 withCommandReplies 和 withHeldDesktopClose 延迟响应，入场前的暂停和断流仍归 controlDesktopRequests。分页中的四次断流都经 `desktop-qa-pages.mjs` 的 `verifyPagingReconnect` 在界面确认离线前暂缓后继连接，再核对连接和在线提示。`desktop-qa-records.mjs` 按历史记录安排验收，`desktop-qa-pages.mjs` 处理分页和命令，`desktop-qa-dispatch.mjs` 分别核对失败任务的接收人及重试引用、派工恢复的请求及实际任务，`desktop-qa-settings.mjs` 复查显示设置。跨进程临时状态放在对应窗口的句柄或闭包中。以往版本的 QA 拖动轨迹只读。架构检查拦截脚本对 globalThis 的直接写入和作用域外的 process.env 修改，包括常用 Object 与 Reflect 操作。

验收凭据要与本次命令退出码一起判断。

- 付费探针先用 verificationOptions 校验选择。已取得写锁的记录先撤回所选目标的旧成功，未尝试的其他样例可保留。
- 桌面目标由模式和套件共同决定。已确定模式但路径无效时写入该模式的失败。未知或冲突选项、已有写入者和不可用输出目录不能替其他运行改写报告。
- 能力报告、设计验收、独立引用预览不接受目标参数。内存验收读取当前数据目录的日志，只接受 `--keep-copy` 以保留私有验证副本。verify-history-memory 在冷读、重开与报告前用 isOwnedOutput 核对独占副本，重开及报告采用恢复后的长度。外部网页验收仅在没有目录参数时使用保存的项目。传入空白目录会失败。

`desktop-qa-report.mjs` 在开窗前验证非空、唯一且按依赖排序的阶段计划，统一结算桌面套件的阶段、失败和清理结果。成功关闭后释放隔离配置和回放副本，失败报告中的 workspace_path 供诊断。自动启动和真实网格的 home 位于报告目录下，按验证产物保留。各验收命令在独立进程运行。进程内桥依赖的临时环境变量由 verification-run.withProbeEnvironment 在退出时恢复，子进程专用配置经启动参数传入。分页先关闭窗口再关闭 daemon，启动验收并发关闭已登记的资源，回放在窗口关闭前收集诊断。停靠恢复依赖原生回放写入的窗口状态。交接与展示从独立配置和所选应用的回放附件启动，在前一阶段收尾成功后可以继续执行。可用 `npm run verify:ui -- --presentation-only --app ./release/AgentsBridge-v2/app` 单跑交接与展示，报告写入 `outputs/ui-presentation-staged`。

完整回放的悬浮球单击和拖动共用按下入口。预览展开后提升验收窗层级，按当前显示器工作区重读收起与展开状态均可见的物理坐标。长距离拖动从工作区中部开始，避免默认右上角的已安装悬浮条覆盖轨迹。实际按下和滚轮继续由 Windows 核对命中的窗口句柄，已开始的拖动保留跨窗移动和释放。

## 4.1 并行修改边界

并行任务按表内所有者划分写范围。涉及同一共享契约时由一方负责生产者、消费者和兼容夹具，独立分支合并后重新生成依赖图。脚本、测试可独立读取生产实现，反向引入工具入口会使加载模块时执行命令。

| 修改入口 | 权威实现与跨边界的实际通道 | 重点验证 |
| --- | --- | --- |
| [派工、停止、评审、额度](#派工与终态) | MCP 的工具表驱动可见列表、身份注入和调用，类型用例将公开字段与 bridge-rpc 的请求逐项比对。bridge-access 拥有令牌和撤销信号，Engine 决定准入、重试与终态。WorkerRuntime 持有原生进程，Journal 持有可恢复事件 | reviewer、mcp-binding、extremes、worker-runtime |
| [历史和实时界面](#事件与持久化) | Journal 索引返回页，桌面会话提交选择与目录。preload 仅转接 IPC。renderer 持有投影、草稿、详情和临时动效，历史重放不派工 | desktop-session、live-subscription、ui-model、verify:paging |
| [桌面设计](#样式与输入) | tokens.css 管颜色与变量，style.css 组合 graph、panels、compact、choices。Modal 管焦点，SettingsMenu 管菜单导航，窗口几何和原生拖动由主进程决定 | verify:design、窗口单测、Electron 回放 |
| [窗口启动和取消](#桌面操作与订阅) | `ui-launcher.mjs` 合并一次在途探测并跟踪仍需展示的合作，`local-pipe.mjs` 定义握手和管道错误分类 | `uiClosed` 从当前请求移除该合作，`ui.closed` 与日志索引负责持久关闭。进程锁不等于窗口已就绪 |
| [受管输出](#文件构建与版本) | `generated-directory.ensureGeneratedDirectory` 返回规范路径与同步身份检查，保存工作树、各级父目录和目标的文件系统身份。单文件替换沿用这个选择，整目录替换用 replaceGeneratedDirectory。`output-lock.acquireOutputLock` 交付同一选择下的目录、持锁检查和释放操作，报告、资产与回放在写入时核对锁和目录 | `tests/generated-directory.test.mjs`、`tests/output-lock.test.mjs`、`tests/native-helpers.test.mjs`、`tests/avatar-preview.test.mjs`。外部演示接受用户指定的目录，由 pinWorkspace 单独约束。首份能力清单允许目标资产目录尚不存在，selectAssets 在独占创建后确定其身份 |
| [验收报告](#构建与验收) | `verification-run.mjs` 的 withProbeOutput 按报告取得 SQLite 写锁，退出后写入器失效。createVerificationWriter 管 JSON 格式、首次撤回和后续更新，每次结算只替换本轮发布的版本。publish 返回该次发布的同步核对函数，供依赖这一版的步骤在写入前复验。延迟截图使用本轮最新版本，失败证据不能掩盖首错。独立演示沿用自己的锁。桌面阶段由 `desktop-qa-report.mjs` 管 | 文件占用导致发布失败时保留上次完整文件，验收仍要核对本次退出码。允许读者硬链接保留已发布版本，暂存文件与追加中的原始帧须为单链接 |
| [探针证据](#构建与验收) | `discover.mjs` 的 cliKinds 为原始诊断提供名册。`cli-probe-run.mjs` 的 createProbeDiscovery 在首次取得回执后才准备工作区。五个启动入口在每轮复用同一安装选择，每份回执独立到期。模型目录、协议请求、授权、恢复和成功判断核对回执与目录。离线汇总保留不创建工作区的路径解析。复用 verification-run 的 withProbeOutput 以每份报告自己的 SQLite 写事务保护原始帧及摘要。openProbeFrames 从空文件发布时核实归属，复用唯一写句柄。流式帧序列化后逐帧检查初始未完成回执、锁、单链接、文件身份和预期长度，摘要提交前按块核对累计内容。批量帧在替换前核对流式记录，提交前复查新文件。摘要只能替换本次尚未完成的回执。probe-clis 的发现与恢复记录、后续请求以本轮总回执为准。单次摘要与能力目录共用事件名规则。capability-report.mjs 区分原生样例、schema 声明和适配器凭据，目录可以包含未重跑的历史样例 | 诊断中断时不再显示同名旧结果。执行授权仍要求本机安装指纹和通过验证的能力记录 |
| [基准资源测量](#构建与验收) | `native/process-tree.mjs` 管进程快照、身份索引、创建时间精度与可选计数器，`scripts/benchmark-sampling.mjs` 管场景级采样 | 身份绑定仅读取出生时间和父链。基准按场景分离样本和错误，不以空轮询推断资源占用 |
| [环境与集成](#权限接入与工作区) | paths 与 config 管数据目录和调度参数。integration 的安装器分别处理供应方配置。smoke 用子进程检查 stdio，协议探针另行测量真实 CLI | integration、bridge-entrypoints、安装检查点夹具 |
| [构建、日志与诊断](#依赖检查与编译) | build-stamp 绑定源码和运行时输出，package-integrity 核对暂存副本。bridge.log、事件日志、验收报告分别用于运行故障、事实重放、单次验证 | check:architecture -- --graph、build、test、package、暂存 Electron |

### 权限、接入与工作区

worker 凭据仅由 daemon 经 bridge-access 签发。本地 issueWorkerEndpoint 提供一次启动的 URL 与令牌，worker-runtime.mjs 同步生成 CLI 环境和 ACP 所需的有序 env 数组。MESH_DEPTH 只写入 CLI 环境。client.mjs 读取端点文件或完整的继承凭据对。MCP 缺少完整凭据时从已核验的桥查询父进程授权，只有显式 null 代表未托管，损坏回执终止启动，mesh_status 与派工使用同一身份。scoped-send 只使用继承凭据。

mesh-smoke.mjs 持有一次性握手、最少工具、公开摘要、输出脱敏与关闭确认。DSH 和 Cursor 选择新会话，允许进程祖先恢复作用域。Kimi 保留已有授权。三者的 smoke-rpc.mjs 只持有直接子进程，Codex 通过 Rpc 使用原生进程容器。测试中模拟 SDK 过滤环境变量的 MCP 客户端也用 SmokeRpc 读取同一个入口并确认关闭。过滤名单、工具可见性和预算更新断言由身份绑定夹具维护。HTTP 错误中只有对应进程能看到的授权由 rpc-protocol.mjs 在解码时遮盖。集成脚本只可依赖自己的客户端、集成根模块与明确的桥端接口。运行时导入须能静态追踪。唯一的 createRequire 例外是 DSH 安装器读取其客户端自带的 YAML。

workspace.mjs 管理工作目录选择、目录身份重验及桥端操作对绝对路径的要求。旧投影查询和已提交的重复回执不依赖当前目录存在。任务准入由 task-admission.mjs 的 createTaskAdmission 组成。admit 处理请求、已提交回执、允许恢复的消息、真实目录与预算检查，通过同步 publish 交给 Engine。activeCollaboration 防止同步事件重入期间淘汰或错误释放。派工前的 worker 选择通过构造参数注入。派工与监控共用一次同步队列扫描。前项仍为原队列对象且在途时可复用驻留检查，实际派工、移出队列和冷读后重新检查。TaskScheduler 保留实际队列及写范围占用权，BudgetRuntime 保留额度结算权。

### 派工与终态

执行选项由 agents.mjs 的 executionFields 定义。routing.mjs 定义 MCP 路由字段、验收字节上限和候选回退。planning.mjs 的 reviewerAssignment 构造持久评审请求，taskPrompt 生成实际派工与恢复简报，投影引用 routing 的结果类型。Engine 持有窗口启动回调和监控计时器，受理关停即停止计时，拒绝关停则继续监测。quietMs 和 hardMs 保留可枚举的只读诊断字段。Engine 持有任务生命周期与 epoch，canDispatch 在启动、配置和派发之间核对当前代际、观察失败、本次硬限及 Journal 的写入可用性。WorkerRuntime 持有物理进程和每次挂接的事件订阅，解绑前先关闭本次回调，未确认回收继续保有原写范围，task-observer.mjs 负责事件与输出故障。TaskCommands 与 TaskOutput 仅供该观察器装配。BudgetRuntime 结算当前成功尝试用量，TaskOutcomes 发布任务及回投事件。原生会话和同步业务观察可以中断流程，准入、结算、文件交付、评审、主动上报、静默推断、硬上限和收尾指标的提交后通知失败单独报告，已提交终态不可由收尾异常改写。

任务边界由 routing.mjs 维护自动候选和验收条件，task-admission.mjs 校验幂等意图与 v1 摘要并持有同步发布保护。Engine 驱动日志和任务投影。TaskScheduler 只接收 ScheduledTask，拥有等待计时、并行槽及入队时的写路径声明，Task 保留队列事件赋予的编号和状态。桌面历史的 RecordedTask 允许两者缺省，taskForEvent 用表键解释历史消息和状态，taskById 同时核对原始编号及类型。任务表的写入类型由目标表决定。check 的活动任务引用供引擎和历史索引核对，发送回执与可编辑的快照独立。

completion.mjs 定义终态、停止、交接和进程回收。SQLite 查询与引擎及桌面订阅复用事件名。review-events.mjs 管整轮验收的分配与结算，artifact-events.mjs 管已发布版本及单文件验收。task-activity.mjs 中的 ActivityHistory 持有进程上报的活动样本，向监测循环提供单轮阈值，向快照提供独立副本。

### 模型与原生会话

discover.mjs 提供应用根目录、MCP 脚本位置和 Windows 的 cursorLayout。Cursor 启动按显式覆盖、入口优先级和版本目录的修改时间选择，安装报告只比较脚本的修改时间。项目与用户的 .cursor/mcp.json 共用 userConfigPath，项目同名配置优先。integration/shared.mjs 控制固定 Node 路径、配置快照和两个 JSON 客户端的写入流程。配置计划绑定原始字节及目录，持锁期间复核逻辑目录和实际目标。已有配置在替换前还需确认本次备份目录、文件身份和原始字节。Codex 执行 TOML 结构迁移，DSH 使用宿主 YAML。四个安装脚本和网格说明更新脚本都只在直接运行时执行。仓库 README 列出按源码根目录执行的预览，各集成目录保留配置和握手差异。Codex 使用当前解释器，DSH、Kimi 与 Cursor 安装时使用 pinnedNode。Codex 与 Kimi 用 installationRequested 校验无参预览与显式 --install，Cursor 与 DSH 通过 installerTarget 限定每次调用的配置路径，DSH 保留 --profile 多选。说明更新不接受参数。检查现有配置后按原始字节建立计划，写入时校验冲突并备份。安装器不访问引擎或桌面状态。

Codex 原生进程参数及握手由 codex-profile.mjs 定义。codex-models.mjs 拥有模型翻页，codex-turn.mjs 匹配原生轮次。ACP 的启动、许可、握手与恢复能力由 acp-profile.mjs 协商。acp-configuration.mjs 独占配置选项和旧模型视图。诊断程序可直接调用协议配置，装配生产适配器仍经 adapters/index.mjs。

只改供应方响应解析与选项时，先跑 `tests/adapter-configuration.test.mjs`。目录并发、缓存或探测变化覆盖 `tests/model-catalog-queries.test.mjs`，任务权限与重试选择覆盖 `tests/task-admission.test.mjs`，原生帧时序和会话恢复覆盖 `tests/adapter-sessions.test.mjs`，进程与传输覆盖 `tests/rpc-process.test.mjs`。多帧会话的模拟服务由 `tests/fixtures/acp-peer.mjs` 与 `tests/fixtures/codex-peer.mjs` 提供，导入时只准备启动配置。

agents.mjs 的 ExecutionSelection、cursor-models.mjs 的原生型号和强度解析规则由选项界面和执行端共享。renderer-api.d.ts 描述便签发出的请求和可读回执 DesktopResults。DesktopArgs 按方法与参数成对表示记录，DesktopRequest 用于界面和验收脚本的泛型调用并保留对应回执。SessionResults 约束会话处理器并单列模拟停止，其他未经核验的控制回包保持 unknown。目录可返回有效但未发布的旧页，被取消才返回 undefined。request-contract.mjs 控制可用的方法与模式。DesktopCalls 取 DesktopParams 中直达桥端的部分，加上 src/session-requests.d.ts 定义的会话请求。模型和命令读取编号、命令详情的预期合作和回放缺文件策略留在本地。只有各字段均可省略的查询可空参调用。ipc-contract.mjs 控制传输通道，bridge-rpc.mjs 复用会话请求并由实际操作表推导 RpcResults，tests/node/bridge-rpc.types.ts 对照桌面所有发出方法、消费回包与分页定义。renderer-contract.types.ts 校验两组键，tests/node/desktop.types.ts 校验宿主注册和回执。tests/desktop-ipc.test.mjs 通过已注册通道核对每个请求的参数与调用次数、实时及回放（均含 QA）回执、拒绝与关闭后的行为。已受理的控制命令独立结算，新的读取遇到关闭时退出。控制器立即响应关闭和最小化，其余动作由 IPC 允许列表收窄后查表。WindowUpdate 限定主进程发布和界面合并的窗口更新。桌面目录内的 .mjs 和 .d.ts 都作为 Node 编译根，入口、preload、协议文件和未被其他模块导入的实现均受检查。渲染器单独编译。类型声明不进入运行包。

### 事件与持久化

event-envelope.mjs 用 eventSchemaVersion 的值约束新写入的版本，JournalEvent 可省略版本或保留旧版本号。[事件模式](../event-schema.json)与全局、项目、合作日志对照。renderer-api.d.ts 引用该定义并约束快照和桌面更新。event-updates.mjs 统一窗口标志和更新名。src/projection.d.ts 描述领域与便签共用的任务等投影字段。HistoryLifecycle 允许旧记录省略状态和代际，仅 stopped 兼容历史 null。RecordedScope 要求从详情捕获身份，IPC 仍只传 collab_id 与 epoch，首发和新建回执保持数字代际。PageResults 约束桥端三个分页操作，renderer-api.d.ts 从中取命令页和消息位置，回放允许缺省读序等历史记录没有的字段。note-model.ts 定义界面发布的只读查询入口，目录摘要只保留导航显示字段。已加载的详情由模型补齐任务、成员与附件集合，回放保留历史空标识与外部活动。选择合作、详情和命令查询共用 loadedCollaboration。只有 collaboration-feed 可调用私有投影更新。RoundReview 的停止确认只属于当前合作及代次，终态恢复独立。check:architecture 也读取 TypeScript AST 中的 AnyKeyword，只有 tests/*.types.ts 的编译负例可用 @ts-expect-error，其他忽略指令由检查脚本根据 TypeScript 解析结果拦截。type-contracts.mjs 按根 tsconfig 解析类型边，包括 JSDoc、相对路径与包内别名。仓库检查与暂存文件检查都由 source-operations.mjs 判定静态操作来源，跟踪内建模块与 Playwright 的默认导出、常量别名和已知全局对象，不凭任意对象的同名属性推断来源。声明文件与事件信封的类型许可不授权 UI 在运行时加载对应模块。

collaboration-events.mjs 拥有合作启动、元数据、缺少选举事件时的协调者推断和冷回放的事件集合。CollaborationCache 只在目标合作读取完毕并恢复停止屏障后才发布驻留对象，任务原位更新与冷重放共用 projectResident。peek 不重排或装入历史，apply 只在新合作开始时创建驻留记录。容量目标为 16，当前读取、准入、在途任务、预留及清理中的会话都受保护。task-events.mjs 登记在途与终态、首帧、输出批次与宿主。taskForEvent 只按历史标量地址查找，taskById 对实时调用另核原值和类型，participant-events.mjs 登记参与者状态，状态观测不能取代会话和执行配置。旧复合状态可携带同一参与者的外部标记及进度，常规观测保留最近自报。展示层用 journalTime 读取活动和命令时钟，错误和复杂标题使用 journalText。message-events.mjs 决定消息与传输回执的区别和历史可见性。event-ownership.test.mjs 按语法树核对共享事件的生产字面量，测试与协议样本独立使用线上的字符串。

Journal 持有原始序号、文件偏移和可追加句柄。准备到索引提交期间禁止再入，成功后先执行领域提交，再按序通知日志监听器。嵌套提交可以同步发生，通知按落盘顺序消费。日志、索引正文和通知共用同一序列化文本。JournalIndex 在写入前预检同一份序列化路由，文件同步后才提交索引事务。数据库只负责派生状态，校验不通过时回到 JSONL，只有数据库损坏主码允许隔离数据库文件。

### 桌面操作与订阅

桌面会话仅由主进程和[会话测试夹具](../../tests/fixtures/desktop-session.mjs)创建。夹具在交给调用方前即登记关闭，子测试只回收自己的会话。测试传输可以用 holdSubscription 等待窗口关闭，支持打开回调中同步关闭。[订阅测试](../../tests/live-subscription.test.mjs)覆盖重连与断开、游标和待处理的实时事件。桌面更新名称由 event-updates.mjs 定义。collaboration-feed.ts 负责订阅顺序、当前页、两条增量游标及元数据与投影的原子更新。use-collaboration-feed.ts 拥有 React 视图、导航栈和在途命令读，model.ts 与 command-pages.ts 分别投影事件和合并分页。

use-desktop-actions.ts 统计未结算的用户操作并发布最近的界面错误。复制与打开文件或目录共用操作计数。标题栏、设置菜单、悬浮条和键盘或指针手势使用同一窗口回调，窗口指令没有回执，不改变忙碌状态。预览失败保留现有提示。use-collaboration-feed.ts 管历史选择，手动切换失败显示提示。创建后选择若同步出错，首发保留草稿并暂停发送。若异步拒绝，仍独立反馈。一次创建并首发算一个操作。collaboration-session.mjs 和停止验收用 completion.mjs 核对创建回执的合作标识及代际，成功才允许草稿记住首发并选中新合作。详情页的单文件验收与整轮验收分别使用 artifact_id 和 review_id。详情切换仅作废本地读取代次，其他预览可继续等待同一正文。命令和模型目录分别持有读取令牌，先在本地作废，再由 renderer-reads.ts 向原请求端发送相应取消。接收端关闭时保留已有提示。

### 评审、交付与引用

RoundReview.tsx 负责整轮验收、直接重试和需要调整模型的入口。task-dispatch.ts 的 isRetryTarget 判断两个重试入口需要的失败状态、工作端和原始编号。use-task-composer.ts 只给已经满足条件且带有原始说明的任务填表。task-dispatch.ts 固定既有合作的草稿目标以及经创建回执验证的首发意图。note-model.ts 的 roundScope 从已加载详情提取控制身份，不能使用目录摘要。DetailPanel.tsx 限制单文件验收为当前有效版本。

App.tsx 组合便签各顶层区块。Deliveries.tsx 排列普通文件和交接。delivery-presentation.ts 分别提供下一轮可用性、恢复条件、展开提示和悬浮球错误。DetailPanel 负责显示选中的文件与发起验收。artifactRowKey 保留编号的原始类型，最近列表以原路径区分文件，任务详情按顺序保留同一路径的多次交付。artifactCards 按文件所在合作查询验收状态。展示层只在可以打开或验收时给出对应的字符串编号。desktopErrorMessage 统一把桌面错误转换为显示文字，协议识别仍读取原始错误。

内容身份由 projection.d.ts 的 ContentIdentity 表示，RecordedDelivery 和 RecordedArtifact 允许历史交接只有说明、文件只有路径，也保留数字或布尔编号。新交付用 Artifact，完成请求仍需完整路径和内容摘要。artifact-events.mjs 固定交付记录，sameArtifactVersion 统一判定界面和引擎验收对应的事件及内容，artifactAcceptance 按本次投影合并单文件与整轮验收证据。delivery-presentation.ts 的 deliveryPresentation 为交付及交接详情和列表解释文件字段与操作条件。completion.mjs 固定完成声明和匹配文件版本，任务报告限定来源任务，合作提交限定各路径最新版。content-blobs.mjs 统一已在内存中的字节摘要和引用解析，artifact-files.mjs 处理大文件的流式校验和版本。它的 readFilePrefix 供入口指纹、探针与历史内存验证按已确认的长度读取，deliverables.mjs 维护清单、交接及文件的复查点。CollaborationStart 在异步读取前取发布身份快照，创建下游合作前复查。桥和桌面用 isArtifactDelivery 检查交付事件种类和指定的合作。桌面按点击时的合作与事件编号筛选，再在执行打开或定位前复核目标版本。

### 样式与输入

avatar-state.ts 决定已注册状态样式及历史回退、参与者图形状态、状态文案和思考阈值唤醒时刻。SettingsMenu.tsx 的 useThinkingThreshold 读写本机偏好。use-presentation-clock.ts 选择渲染视图与刷新策略。motion.ts 按几何提交修订号播放视图过渡，紧凑形态的共享头像在原位缩放。App 提供选中的合作并持续持有手势，CompactView.tsx 渲染两种紧凑形态。compact-presentation.ts 统一动作、交接、同行消息、标题、告警和窄行错误的优先级，再按悬浮条和球生成各自的同行、拖动文案、计数或交付提示。presentation.ts 的 roundActivity 统一各窗口的活动与待处理计数，presentation.ts 的 agentName 和 messageRouteLabel 统一显示名，关系图仅为有端点的消息连线。名称回退不会扩大自动加入图的外部身份集合。presentation.ts 的 messageHistory 按合作索引可见消息并遍历上游，messageGraph 按有序端点生成可见关系，graph-layout.ts 把关系、尺寸和焦点消息转换成坐标、连线与气泡，chip-layout.ts 处理避让。组件不直接加载增量投影，collaboration-feed.ts 统一初始化和更新视图。

### 构建与验收

真实执行工具通过 scripts/verification-options.mjs 解析名单。scripts/cli-probe-process.mjs 为诊断与性能基准统一回收一次性进程，从协议响应提取同一会话的真实回答。适配器能力和型号执行的会话验证由 scripts/adapter-probe.mjs 持有。前者复用 TaskCommands 合并分段输出并确认证据来自最终成功且输出标记行的命令。后者独占一次模型目录，按 executionProbeAgents 限制型号探针，每次发送独立核对 requested、applied、验证说明及回复。两个入口均在清理结束后确认安装指纹，只有成功分支提供 VerifiedProbe。

PID 存活状态由 native/process-tree.mjs 的 processPresence 提供。权限拒绝和无效值都无法证明进程退出。包括测试在内，直接调用 process.kill 只允许在进程观察与进程树终止模块中使用。测试通过子进程句柄或夹具自行退出做清理，按进程号等待只允许存活时继续轮询。进程树归属还需 processAncestors 按创建时间核对。scripts/pid-marker.mjs 统一读取停止验收、桌面离线验收和测试中的单个进程号。只接收 64 字节以内的单链接普通文件和可供状态查询的十进制进程号，空内容继续等待。进程标记和清理等待按单调时钟计算，真实停止验收在创建、派工及 PID 轮询前后核对报告与工作区，并在任务检查后复核文件身份。离线桌面验收在读取前后复核本轮工作区，标记变更时不查询进程。任务归属及宿主启动记录、下一代停止屏障、任务取消和 processes.terminated 必须按序成立。标记只用作证据，终止动作只由桥执行。completion.mjs 的 isProcessCleanup 统一解释清理回执，projectTerminalOutcome 只采信代际相符的有效结果。旧记录可缺代际或明细。

原生编译和引用预览通过临时目录的 stageInput 写入独占输入，外部操作前后使用发布回执复核文件身份及内容。编译缓存和生成目录按 scripts/temporary-directory.mjs 记录的文件系统身份校验事务工作区，核验通过后才使用结果。发布和回滚每次尝试前均要核对来源与空闲目标，清理前复查备份身份。无法回滚时保留事务目录及两次异常。窗口偏好与生成目录共用 isWindowsRenameError，等待时机与允许的系统错误由各自调用方决定。

验收命令的环境变更由 `scripts/verification-run.mjs` 限定在回调内。测试用 `tests/fixtures/environment.mjs` 的 fixtureEnvironment 在同一用例内多次覆盖，子测试结束后恢复父测试原值。写入与子进程启动共用 environmentKey 匹配键名，恢复时保留原有拼写和是否存在。临时根切换用 fixtureTempDirectory。导入模块才需要的变量只在 withProbeEnvironment 内设置。子进程专用变量放入启动选项。架构检查覆盖脚本、测试和测试夹具的直接环境写入。

脚本和用例等回执时使用 `scripts/verification-step.mjs` 的 waitForStep，保留各自时限。超时只结束等待，进程、读取和连接由启动方回收。检查器会拦截 `Promise.race` 数组中直接调用 `node:timers/promises` 的 `setTimeout`。仅检查内存通知时可观察下一轮事件循环。

测试里需要让内置模块的命名导出也看到替换时，使用 `tests/fixtures/builtin-mocks.mjs` 的 mockBuiltin。需要精确保留函数自有属性时用 replaceBuiltin。只有后续操作要用原实现时才提前调用 restoreBuiltins。各用例结束自动恢复自己的函数和模拟时钟。需要同时控制定时器模块的命名导出时，用 mockTimerExports 启用时钟，再登记对计时函数的观察。检查器禁止运行及类型测试入口直接同步内置导出。独立子进程的引导代码按进程退出回收。

同步执行 Windows PowerShell 的用例用 `tests/fixtures/powershell.mjs` 的 runPowerShell。调用方断言退出码和输出，异步安装锁仍由用例控制运行进程。

普通测试通过 tests/fixtures/directory.mjs 注册夹具目录，文件级 after 在用例清理之后统一释放。需要提前释放的工作区直接使用 scripts/temporary-directory.mjs 绑定身份的 remove。scripts/temporary-directory.mjs 是架构检查允许直接使用 mkdtemp 系列的唯一入口。临时目录保留可验证身份的清理能力。scripts/verification-run.mjs 的 beginVerificationRun 为实时桌面和网格验收保留 run 目录，返回报告和同步核对方法，后者同时校验目录与本次待定报告。

### 依赖检查与编译

source-files.mjs 负责识别 JS 和 TS 模块，枚举普通文件。主界面、头像预览和引用预览的入口及本地配套文件也在此声明。预加载入口取 staged-runtime-imports.mjs 的 preloadSource。改动上述文件时，依赖图按实际配方追溯对应的构建或验证脚本。构建和仓库检查共用 staged-runtime-imports.mjs 的 moduleInputs。事件名称检查、脚本导入检查和隔离的 CLI 夹具共用源码枚举，后两者只取 .mjs。导入约束由 check-architecture.mjs 的私有模块表定义，Journal 独占日志索引，索引独占源行读取器，测试和脚本也受约束。daemon 组合 Engine 与 Journal，bridge-rpc 仅以类型边选取注入的这两个服务及凭据、桌面启动器各自的可用方法。CatalogQuery 是便签和本机接口可用的公开模型查询，只有目录内部可覆盖启动配置。只有工厂装配具体 worker，DSH 与 Kimi 的专属行为分别由会话和适配器调用。preload 只依赖 electron 与 ipc-contract.mjs。静态图包含字面量动态导入。构建清单内的源码和集成脚本拒绝不可追踪的导入。source-operations.mjs 统一调用、绑定及内建模块别名识别。DSH 安装器按目标读取 YAML，维护脚本可动态选择验收目标，靠集成测试覆盖这些外部加载。

渲染器只用 ts 与 tsx。根目录 tsconfig.json 覆盖便签、预览、类型用例及其依赖，tsconfig.node.json 继承严格选项，单独加载 Node 类型、全部桥端、桌面、native、integration、scripts 模块和 tests/node/*.types.ts。新增命令和脚本依赖均须直接纳入编译根，删除其最后一个导入方不会失去检查。新增 src 区域的模块也应由至少一个项目直接收录。编译覆盖和发布文件清单分别由类型配置和构建配方决定。两个配置都直接检查 src 根目录的公共声明，共用 strict、noUncheckedIndexedAccess 与 checkJs。moduleInputs 通过 build-stamp.mjs 的 isBuildSourcePath 判定构建输入。仓库检查覆盖 src、native 及参与构建和暂存的脚本，动态 import 要求使用可追踪的字面量。架构检查以继承后的选项为准，禁止单独关闭严格选项或跳过声明检查。领域和桌面 JS 保留 Node 直接执行能力。check:types 做无输出的类型检查，check:architecture 核对实际编译根文件，检查运行时与仅用于类型的依赖方向和循环。type-contracts.test.mjs 在关闭未用变量诊断时额外核验全部反向类型断言。type-contracts.mjs 按每个实际加载源文件的编译项目解析引用，合并两边的目标。它将编译后擦除的导入、JSDoc 和三斜线声明引用合并为 -types-> 边，同一目标已被运行时导入时只保留运行时边。外部运行时包和编译器显式加载的 types 提供者由 package.json 声明。仓库检查同时核对直接依赖仍被模块或编译配置使用。[Windows 工作流](../../.github/workflows/verify.yml)核对检出换行、依赖方向、编译、测试、打包、浏览器和五套指定应用验收。构建不依赖生成的 JS 或声明文件。

测试引用仓库源码或离线程序时按模块位置或 projectRoot 定位。重载用例在临时目录内复制当前工作树的桥，复制后同步恢复原目录。头像预览构建、预览验证和架构检查把启动目录当作待处理的项目，夹具可用独立项目调用这些脚本。CLI 的相对安装位置仍按任务工作区解析。

npm test 将带引号的 `tests/**/*.test.mjs` 交给 Node 递归匹配，按文件串行执行。该后缀留给文件，使用同一后缀的目录也会被 Node 选作入口。staged-runtime-imports.test.mjs 比较执行清单和普通源码文件，覆盖深层路径与空格。`tests/type-contracts.test.mjs` 还用主机编译配置检查运行测试和夹具 `.mjs` 的名称与导入绑定，包括未执行的回调。保留位置的未用参数以下划线开头。所有 `.types.ts` 用例都要求直接纳入编译，tests/node/ 下由主机项目负责，其余测试目录由渲染项目负责。验收脚本可以复用 tests/fixtures 下的辅助模块。type-contracts.mjs 沿打包器记录的运行依赖追踪这些夹具，执行脚本的环境、文件、浏览器和窗口操作检查。共享代码不能把测试框架或直接操作 SQLite 的测试专用能力带入脚本。普通服务测试使用 `tests/fixtures/daemon.mjs` 的 fixtureDaemon 传入隔离目录，在准备业务数据前自动登记关闭。启动失败、重开、保留状态和需要观察关闭结果的用例自行控制服务。只需要引擎和日志的用例使用 `tests/fixtures/controlled-collaboration.mjs` 的 fixtureEngine，需要手动完成任务的默认协作使用 controlledCollaboration。在构造前注入旧记录用同步的 seed。验证不得创建工作进程时传入 `factory: noWorkerLaunch(t)`，即使引擎吸收了异常，也能在测试结束时发现启动尝试。需要从相同目录读取落盘数据时等待 reopen。省略参数沿用当前配置，传入对象会整体替换旧配置。若保留关闭被拒，先处理原引擎仍在进行的工作。模拟进程丢失时单独控制旧日志的关闭边界。单独读写日志时使用 `using journal = new Journal(home)`，在重开或改动磁盘内容之前结束该作用域。直接编辑索引或模拟占用锁时也用 `using` 限定 SQLite 连接，重试放在释放之后。仅供测试的夹具和擦除的类型引用保留原有范围。任何模块都不能把运行或类型测试入口作为依赖。

[架构用例](../../tests/staged-runtime-imports.test.mjs)先验收正常项目，再在同一目录检验故障组合。[项目夹具](../../tests/fixtures/architecture-project.mjs)按规则归放输入和独立预期，仓库和暂存检查逐条比较完整诊断，重复项保留。添加规则时同时给出可用路径、违规输入和预期结果。
