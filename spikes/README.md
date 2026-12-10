# M0 技术验证

M0 只回答“架构是否成立”，不追求可用产品。四个 spike 各写一页结论；结论回写 spec/ADR 后再进 M1。

## 状态（2026-12-10）

| # | Spike | 状态 |
|---|---|---|
| 01 | ACP 适配器 | **PASS（有约束）**，见 [01-acp/RESULT.md](01-acp/RESULT.md) |
| 02 | 每节点 code-server | **PASS（有约束）**，见 [02-code-server/RESULT.md](02-code-server/RESULT.md) |
| 03 | 运行状态机与恢复 | **PASS**：纯逻辑 13/13 + Postgres 5/5，见 [03-engine/RESULT.md](03-engine/RESULT.md) |
| 04 | 工具插件执行器 | **PASS 6/6**，见 [04-plugin/RESULT.md](04-plugin/RESULT.md) |
| 05 | pi ACP 接入与配置隔离 | **PASS（有约束）**：DeepSeek Flash 跑通 prompt/工具/cancel/usage；容器挂载待验证，见 [05-pi/RESULT.md](05-pi/RESULT.md) |

## 环境事实

- Windows 10 Enterprise LTSC 2021
- Node 24.18.0，npm 11.16.0
- Claude Code 2.1.337
- Docker：未安装；WSL：无发行版
- ACP 适配器：`@agentclientprotocol/claude-agent-acp@0.116.0`
- ACP SDK：`@agentclientprotocol/sdk@2.13.2`，`PROTOCOL_VERSION=1`
- 适配器入口是 ESM；SDK 2.x 使用 `client().connectWith()`，不是旧版 `ClientSideConnection`
- ACP v1 schema **包含** `usage_update`（`used/size/cost`）；是否上报取决于适配器

## 运行 01

```bash
cd spikes/01-acp
npm install
npm start -- basic
```

`ANTHROPIC_API_KEY` 从环境读取；不要提交到仓库。

## 结论存放

每个 spike 通过后在对应目录写 `RESULT.md`：假设、命令、原始输出、结论、对 spec 的影响。
