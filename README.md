# AgentsBridge v5.0.0

简体中文 · [English](README.en.md)

AgentsBridge 把本机的多个 Agent CLI 接到同一张 Windows 协作便签。你可以指定执行者、查看进展和文件交付、退回修改、验收结果，或直接停止整轮合作。桥服务和历史记录留在本机。真实任务由选中的 CLI 及其供应商处理。

## 5.0.0 有什么变化

- **派工和交付**　创建合作和交付文件可携带请求编号。重试时复用编号，以便识别重复请求。文件按内容校验，旧版交接保留可追溯的版本。
- **历史与回放**　手动选中一轮历史后，收到新合作也能停在原页。选择「恢复跟进」返回最新进度。样例回放使用「模拟停止」。真实合作中的「停止」会终止任务。
- **用量与预算**　每次尝试分别记账。待核对的负费用单独显示。达到预算后，已接纳的任务仍能交付，桥会拒绝新派工。
- **进程与权限**　受派进程只读取获授权的合作。Windows 进程管理覆盖启动阶段，停止后拒绝过期会话的回写。写入范围用于协调任务冲突，实际文件权限由操作系统和 CLI 决定。
- **升级与恢复**　独立构建历史索引，保留旧索引及原始日志。桌面安装先检查备份和新包，试启动通过后再切换。安装遇到冲突时保留可核对的文件。

更多细节见 [22 项变更与验证](docs/governance/v5.md)。

## 快速开始

这是 Windows x64 源码发行版。请准备 Node.js 24、npm 和 Windows .NET Framework 4.x 的 C# 编译器。解压后在项目根目录打开 PowerShell。首次安装依赖和准备 Electron 时需要联网。

```powershell
npm ci
npm run prepare:electron
npm run build
npm run replay
```

回放使用随包合成数据，不调用模型。验证过路径后可运行 `npm test` 执行离线回归。Windows 默认使用软件合成，启动时可传入 `--enable-gpu`。

### 接入真实 CLI

先在本机安装并登录目标 CLI。选择一个执行者进行验证，再启动应用。

```powershell
npm run verify:adapters -- codex
npm start
```

也可以选择 `dsh`、`kimi`、`cursor` 或 `antigravity`。**验证会向所选供应商发起真实请求，可能产生费用。** 探针会请求在隔离工作目录中执行输出固定标记的命令，并检查新会话与恢复后的上下文。每次只验证所需的客户端。升级 CLI 后，原验证记录若与新程序不符，需要重新验证。详见 [CLI 能力](docs/cli-capabilities.md)。

可以明确指定执行者，也可以按任务类型、复杂度和预算自动路由。使用 `mesh_models` 检查本机实际可用的模型及推理强度。Antigravity 须显式指定。模型画像是定性调度参考，不能代替供应商报价、当前可用性或实测数据。参阅 [模型画像维护](docs/model-profiles.md) 和 [MCP 契约](docs/mcp-contract.md)。

## Harness 安装

需要从外部客户端调用 mesh 时，在准备长期使用的源码目录运行相应的预览命令。

```powershell
node integration/codex/install.mjs
node integration/dsh/install.mjs
node integration/kimi/install.mjs
node integration/cursor/install.mjs
```

预览会列出目标和计划。核对后，只给要执行的命令追加 `--install`。安装器使用当前 Node 和这份源码下的 `src/bridge/mcp.mjs`，会替换已有的 mesh 项并按迁移规则移除旧 Grix 项。已有配置在写入前备份。逐项核对 [Codex](integration/codex/README.md)、[DSH](integration/dsh/README.md)、[Kimi](integration/kimi/README.md) 和 [Cursor](integration/cursor/README.md) 的说明。

如果希望入口跟随桌面版覆盖升级，可在已核对的桌面安装目录下选用 `resources/app/src/bridge/mcp.mjs`，保留各客户端身份和其他参数。源码安装器会重新指向运行它的代码树。切换后请等当前任务结束，再重连 mesh 或重新打开客户端。

## 桌面打包与本机升级

在同一份源码上完成构建和测试。正式打包时封存一次已测的 Windows 辅助程序，并使用输出的 SHA-256 核对封存内容。

```powershell
npm test
if ($LASTEXITCODE) { throw 'Tests failed' }
$native = npm run --silent seal:native | ConvertFrom-Json
if ($LASTEXITCODE -or -not $native.sha256) { throw 'Native verification failed' }
npm run package:desktop -- --native-sha256 $native.sha256
```

整套应用生成在 `release/AgentsBridge-v2/desktop`。目录名沿用原约定，实际版本以包内清单为准。各机器生成的运行描述含本机路径，不要把本地安装目录或个人备份当成公开发行包。

如需安装，先结束任务并退出便签。升级旧版前运行 `npm run --silent install:local -- -InspectInstalled`。新装或具有有效清单的旧版可执行 `npm run install:local`。没有清单的早期版本需先核实归属，再用 `-LegacyDigest` 传入核实的摘要。中断后用 `npm run --silent install:local -- -InspectRecovery` 检查状态。保留原程序、资料快照和附件归档，恢复时避免覆盖此后新增的记录。

## 数据与开发

数据默认保存在 `%LOCALAPPDATA%\AgentsBridge\mesh-v2`。使用 `AGENTSBRIDGE_HOME` 可以为测试设置独立目录。事件日志是历史依据，SQLite 索引可重建。端点凭据、对话、附件、本机验证记录和配置备份应留在本机。

[开发导航](docs/governance/README.md) · [模块边界与状态所有权](docs/governance/architecture-map.md) · [运行架构](docs/architecture.md) · [事件协议](docs/events.md)
