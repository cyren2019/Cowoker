# 01: 容器运行时与 AgentRuntime 端口（前置重构）

**What to build:** 把智能体节点的执行从当前假 harness 逻辑里抽出来。平台通过一个有标签的 ContainerRunner 启动、停止和清理容器；**智能体节点**只通过 AgentRuntime 端口执行；测试与本地演示使用假的 AgentRuntime。现有 smoke 的智能体 → 人工 → 智能体路径保持不变。

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] 智能体节点只通过 AgentRuntime 端口执行；假 harness 不再直接写在协调器里。
- [ ] ContainerRunner 按运行/节点标签启动、停止、列出容器；API 启动时清理没有活跃运行引用的孤儿容器。
- [ ] 测试使用假 AgentRuntime，不依赖 Docker、pi 或真实凭据。
- [ ] 现有 smoke 通过；生产路径不会默认执行假 harness。
- [ ] 容器启动失败与停止超时都有可读错误并写审计。
