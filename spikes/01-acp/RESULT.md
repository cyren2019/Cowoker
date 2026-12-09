# Spike 01 结论 — ACP 适配器

日期：2026-12-10
版本：`@agentclientprotocol/claude-agent-acp@0.116.0`、`@agentclientprotocol/sdk@2.13.2`、`PROTOCOL_VERSION=1`
环境：Windows 10、Node 24.18.0、Claude Code 2.1.337、`ANTHROPIC_API_KEY` 已设置

## 结论

**PASS（有约束）**。无 IDE 的 ACP 客户端可以完成 initialize、session/new、prompt、流式、cancel、permission、usage。但它不能直接继承宿主的 Claude Code 配置。

## 实测

| 场景 | 结果 |
|---|---|
| basic | protocol=1，session 创建成功，流式文本包含 `COWOKER_ACP_OK`，`stopReason=end_turn` |
| cancel | 首个 chunk 后发送 `session/cancel`，`stopReason=cancelled` |
| permission | 设置 `default` 模式后，写文件/执行命令触发 2 次 `session/request_permission`；文件创建成功 |
| usage | `usage_update` 可用：26,851→28,305 used，`cost` 从 $0.134 到 $0.218 |
| modes | `default / acceptEdits / plan / auto / bypassPermissions`；**会话默认是 `auto`** |
| capabilities | `loadSession`、`resume`、`fork`、`list`、`delete`、`close`、`options`、`systemPrompt.override`、`additionalDirectories`、MCP http/sse/acp |

## 必须回写的设计约束

1. **配置隔离与认证是 M1 的硬前提**：空 `CLAUDE_CONFIG_DIR` 会 `Authentication required`；使用宿主配置则继承 `~/.claude` 的 hooks。实测中 SessionStart hook 污染了每条回复，一个损坏的 PreToolUse hook 还阻断了 Write 工具，agent 被迫改用 PowerShell。同一轮运行还在仓库根目录留下 5 个 0 字节垃圾文件（名称来自客户端源码片段），原因未完全定位，但与宿主 hook/配置继承同时出现；隔离后应复测。平台必须为每个 harness 提供**预认证、无宿主 hooks** 的独立 config dir。
2. **默认模式是 `auto`**：不显式切换，适配器会自动批准权限。平台必须调用 `session/set_mode` 到 `default`，且永不暴露 `bypassPermissions`；OS/容器沙箱仍是最终边界。
3. **用量可记账**：ACP 的 `usage_update` 提供 `used/size/cost`。单会话基线约 27k tokens，短回合 $0.13–0.22；4 并发会话的预算要按此估算。
4. **权限请求不是安全边界**：简单 `echo` 在 `default` 模式下被自动放行；写文件/执行命令才触发请求。不要依赖 ACP 权限请求做隔离。
5. **thought 流很吵**：一次短任务产生数百条 `agent_thought_chunk`。平台必须聚合后再落库/推送，不能逐条建审计行。
6. **SDK 2.x API 已变**：使用 `client().connectWith()`，不是旧版 `ClientSideConnection`；适配器是 ESM。M1 固定这两个版本并做能力探测。

## 对 spec/plan 的影响

- `session brief` 可通过 `systemPrompt.override` 或首条 prompt 注入；M1 验证哪种更稳。
- 祖先目录读取可用 `additionalDirectories`；只读仍靠容器挂载。
- Harness profile 必须包含预认证 config dir；容器镜像要提供认证注入方案。
- 成本、模式、配置隔离三条已写进实施计划的风险与 M1 范围。

## 未验证

- 进程重启后的 `session/resume`。
- 模型选择（`config options`）的具体调用。
- DSH 适配器（未安装/未测）。
- 多会话并发与资源占用。
