# harness 生命周期：宽限取消、内存 FIFO 并发与可重试预检

> 状态：accepted（M1，#4）

**取消**由引擎事件与应用层共同完成。`run.cancel` 或 `POST /runs/:id/nodes/:nodeId/cancel` 先把 `running`/`ready` 节点状态置为 `cancelled`，再调用 **AgentRuntime.cancel**：按 `run`/`node` 找到活跃容器，调用 Docker stop（`t=5`）。容器收到 SIGTERM 后，会话运行器发送 ACP `session/cancel`，等 prompt 返回 `cancelled` 后写 `result.json` 并退出；若 5 秒内未退出，Docker kill。运行时把 cancel 结果映射为 `{cancelled:true}`，执行器只写 `agent.runtime.cancelled` 审计，不再改节点状态。没有 `result.json` 但此前已请求取消的容器也按取消处理。

**并发**由协调器在 tick 内做内存调度：全局默认 4、单项目默认 2，来自 `AGENT_CONCURRENCY_GLOBAL` / `AGENT_CONCURRENCY_PROJECT`。每个就绪节点第一次被看到时分配 FIFO 序号；超过上限的节点保持 `ready`，不新增状态、不写队列表。人工节点不占名额；同一节点由 `inFlight` 保证单飞。

**准备/预检/认证失败**（角色卡/模型/凭据/配置错误、容器启动失败）立即 `node.fail`，错误可读，并在事件上标记 `retryable: true`。引擎遇到可重试失败且没有其他进展时保持运行 `running`，不自动进入 `awaiting_decision`；负责人可手动 `node.retry`。非预检的 harness 运行异常（异常退出、缺 `result.json` 等）仍按原语义进入等待裁决。重启恢复保持“先停旧容器、再 `fail → retry`”的 ADR-0008 顺序。

## 考虑过的选项

- **只 kill 容器**：实现最省，但没有 `session/cancel`，违反 #4 的验收，也会丢失 transcript 的取消原因。
- **持久化 FIFO 队列**：跨重启严格保序，但 M1 的并发只有 4/2，新增表与清理逻辑不划算；重启后按运行创建时间 + 节点顺序重建队列。
- **自动重试预检失败**：spec §5.2 明确节点失败不自动重试；保留手动重试。
- **节点取消后立即结束运行**：会让独立分支无法继续；保持运行，等所有可推进节点收敛后再按“无路可走”进入裁决。
- **API 侧 attach 到容器发送取消**：ContainerRunner 没有 attach，且容器内运行器已在 stdio 上持有 ACP 会话；用 SIGTERM 作为取消入口更小。

## 后果

- 取消是优雅的但非无限等待：5 秒宽限后强制 kill，节点直接 `cancelled`，可能留下半成品文件；transcript/result 仍可用于审计。
- 并发顺序在进程内维护，重启后按数据库顺序重新排队，不保证跨重启的精确 FIFO。
- 可重试失败会让运行停在 `running` 且没有 `ready` 节点，直到负责人重试或终止；这是有意的，避免把可修复的凭据问题直接送进裁决。
- `agent.cancel.requested` / `agent.cancel.stopFailed` / `agent.runtime.cancelled` / `run.node.cancel` 都进审计；运行取消仍保留已有节点的完成结果。
- 单节点取消后运行通常进入 `awaiting_decision`；M1 的裁决 UI 仍只有终止运行，接管与加轮留到 M2。这是对冻结规格 §5.1 的最小修订（节点取消也视为“无路可走”），已在规格中标注。
