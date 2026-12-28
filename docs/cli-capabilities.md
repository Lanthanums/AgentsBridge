# 本机 CLI 验证

[适配器能力定义](../src/bridge/agents.mjs)描述可用协议。[随包清单](../assets/cli-capabilities.json)只包含协议字段，不能证明当前机器已经完成验证。

## 验证一个客户端

先安装、登录该 CLI，再选择一个执行者。例如 `npm run verify:adapters -- codex`。这个命令会向所选供应商发起两轮真实请求，可能产生费用。第一轮检查会话和输出固定标记的命令，第二轮检查恢复后的会话身份、上下文和回复。验证失败、程序更新或进程未能正常释放时，不会签发新记录。

适配器和模型验证把通过的记录写到用户数据目录下的 `assets/cli-capabilities.json`。可通过 `AGENTSBRIDGE_HOME` 选择数据目录。相同 CLI 的旧版 `cli-verifications/<agent>.json` 只会在新版没有对应记录时读取。已被撤销或与当前客户端不符的记录不能授权启动。工具输出、回复及会话编号只留在本机诊断目录。

## 本地事件摘要

`node scripts/capability-report.mjs` 汇总此前保存在 `outputs/cli-probes/` 的本地探测文件，核对 CLI 指纹和会话验证结果。它也会更新下面的事件名清单。发布源码前还原本节模板，勿提交诊断记录、用户目录、凭据或设备指纹。

<!-- observed-cli-events -->

<!-- /observed-cli-events -->
