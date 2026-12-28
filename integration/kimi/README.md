# Kimi harness

参阅[源码安装说明](../../README.md#harness-安装)选择代码树并预览。安装器读取非空的 `KIMI_CODE_HOME`，未指定时使用用户主目录下的 `.kimi-code`，目标文件为 `mcp.json`。预览结果中的 `owning_config_source` 和 `config_path` 说明本次选择。安装器只接受 `--install` 写入开关。

与 Cursor 共用 [JSON 迁移和发布规则](../shared.mjs)。写入的环境标识为 `AGENTSBRIDGE_AGENT=kimi`。更新后新建会话并用 `/mcp` 检查连接。

## 验证

`node integration/kimi/smoke.mjs` 优先继承已有受管会话的端点和身份，未继承时使用当前用户的端点。已有会话的合作标识和代际会保留。检查要求受管工具存在并排除 `mesh_create`，具体集合由 [inspectMesh](../mesh-smoke.mjs) 核对。

参考 [Kimi MCP 配置](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/mcp.html) 和 [Kimi 配置文件](https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/config-files.html)。
