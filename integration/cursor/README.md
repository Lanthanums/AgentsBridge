# Cursor harness

从[仓库安装说明](../../README.md#harness-安装)进入预览。安装器默认选择用户主目录下的 `.cursor/mcp.json`，同时读取当前源码目录的 `.cursor/mcp.json` 摘要。检查 `config_path` 和 `project_mcp`。如果项目有同名服务，先核对项目覆盖。安装器报告 `CURSOR_CONFIG_DIR` 是否已设，不用它重定向用户配置，也不写入批准、禁用或插件列表。

`--config <path>` 可以把计划指向一份夹具。重复指定时所有值必须指向同一路径。未传 `--install` 时只预览。与 Kimi 共用 [JSON 迁移和发布规则](../shared.mjs)。写入的环境标识为 `AGENTSBRIDGE_AGENT=cursor`。更新后从新会话核对实际加载的服务。

## 验证

`node integration/cursor/smoke.mjs` 从仓库根目录运行。它启动 MCP 子进程，不启动 Cursor 模型。通过 `--mode scoped` 验证已有端点，通过 `--mode unmanaged` 验证独立启动。默认模式和工具要求见 [mesh-smoke.mjs](../mesh-smoke.mjs)。

受管会话可能过滤环境变量。独立启动的 MCP 子进程如果仍在受管进程树中，桥可以按进程归属恢复作用域。没有 `mesh_create` 时需要在 `mesh_status.mesh.binding` 看到 `process`。预览配置中不保存合作凭证。

参考 [Cursor MCP](https://cursor.com/docs/mcp) 和 [Cursor CLI MCP](https://cursor.com/docs/cli/mcp)。
