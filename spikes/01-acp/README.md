# Spike 01 — ACP 适配器

## 要回答的问题

1. `@agentclientprotocol/claude-agent-acp` 能否在无 IDE 的情况下独立跑起来？
2. `session/new`、`session/prompt`、流式 `session/update`、`session/cancel`、`session/request_permission` 是否可用？
3. ACP v1 是否提供 `usage_update`（used/size/cost）？
4. 编排器重启后能否用 session id 恢复？（本 spike 暂不覆盖，见 M1）

## 运行

```bash
# 需要 ANTHROPIC_API_KEY 或已登录的 Claude Code
npm install
npm start -- basic       # 正常对话
npm start -- cancel      # 流式后取消
npm start -- permission  # 触发一次工具权限请求
```

工作目录是 `spikes/01-acp/workspace/`，不会写仓库其他位置。

## 通过标准

- `initialize` 返回 `protocolVersion=1`。
- `session/new` 返回 sessionId。
- `basic`：`stopReason=end_turn`，文本包含 `COWOKER_ACP_OK`。
- `cancel`：`stopReason=cancelled`。
- `permission`：`permissions > 0`，且工具输出包含 `cowoker-acp-ok`。
- 若 `usage_update` 出现，记录 `used/size/cost`；未出现则记录为“适配器未上报”。

## 已知风险

- 适配器会启动 Claude Agent SDK 子进程；Windows 上直接 `kill()` 可能留下孙进程。
- 每次运行消耗真实 token；basic 模式只发一条极短 prompt。
- `ANTHROPIC_API_KEY` 只从环境读取；不要写进仓库。
