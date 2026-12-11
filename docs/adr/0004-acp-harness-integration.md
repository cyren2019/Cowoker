# 外部 harness 通过 ACP 接入

> 状态：部分被 [ADR-0009](0009-pi-as-m1-harness.md) 取代——M1 的 harness 改为 pi；ACP 作为唯一线协议的结论不变。

Claude Code、Codex、DSH 各自有私有集成方式，逐家写适配器会把平台锁死在少数产品上。我们改为在内部定义 AgentRuntime 端口，把 ACP（Zed 的 Agent Client Protocol）作为唯一外部线协议：一次节点执行起一个 harness 进程，cwd 锁在节点目录，session id 持久化以支持进程恢复，沙箱权限在容器/OS 层强制而不是写在 prompt 里；v1 先跑通 Claude Code，Codex 第二；DSH 通过 openma-ai/deepseek-harness-acp 适配器接入（https://github.com/openma-ai/deepseek-harness-acp），作为第三个目标。

## 考虑过的选项

- 为每家 harness 写原生 SDK 适配器：能力最全，但维护成本随 harness 数量线性增长。
- 只支持一家 harness：v1 最简单，但不符合“接入 claude、codex、dsh”的需求。

## 后果

- ACP 的能力覆盖决定平台能展示的会话功能（流式、取消、用量）。
- harness 进程的生命周期与并发上限需要单独治理。
- 第三方 ACP 适配器（如 DSH 的 deepseek-harness-acp）成熟度不一，接入前需验证流式、取消与用量能力。
