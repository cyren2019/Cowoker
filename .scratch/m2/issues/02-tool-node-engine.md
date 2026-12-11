# 02: 工具节点接入运行引擎

**What to build:** 流水线中的**工具节点**绑定一个插件 operation；运行到该节点时提交作业，同步完成直接 `done`，异步接受进入 `waiting_external`，平台轮询到 `done`/`failed`；产物按输出声明校验；运行或节点取消会取消作业；API 重启后已接受的作业继续收敛。

**Blocked by:** 01 工具插件 manifest 与 Executor 端口。

**Status:** ready-for-agent

- [ ] 图节点类型 `tool` 的配置：pluginId、pluginVersion（可选）、operationId、inputs/env、timeout。
- [ ] 运行前校验：插件与 operation 存在、输入符合 inputSchema（v1-spec §4.6）。
- [ ] 节点状态 `ready → running → waiting_external → done/failed`；异步 jobId 持久化。
- [ ] 外部作业上限全局 8（可配置）；超限保持 `ready` 排队。
- [ ] 取消运行/节点会 `DELETE` 外部作业并写审计；超时 = `failed` 且错误可读。
- [ ] API 重启后恢复轮询已接受的作业；作业不存在/过期时节点 `failed` 并给出原因。
- [ ] 产物按节点输出声明（glob/必需）检查，缺失不能 `done`。
- [ ] 测试覆盖同步、异步、超时、取消、重启恢复与输出缺失。
