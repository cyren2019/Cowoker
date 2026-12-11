# pi 会话在 harness 容器内运行，经 /control 交换结果

> 状态：accepted（M1，#3）

**AgentRuntime** 的容器实现不通过 Docker attach/exec 驱动 ACP，而是在 harness 镜像内运行一个 ACP 客户端进程（`infra/harness/src/session-runner.mjs`），由它启动 `pi-acp`、驱动 pi 会话。API 只负责准备挂载与文件，然后等待容器退出：

- `/control/execution.json`：session brief、渲染后的 prompt、模型、cwd、超时。
- `/control/transcript.jsonl` 与 `transcript.md`：逐事件 transcript 与聚合视图（助手输出、思考、按 `toolCallId` 聚合的工具更新）。
- `/control/result.json`：成功/失败、stopReason、sessionId、usage、工具数、耗时；成功与失败都写。
- `/agent`：每会话临时 `PI_CODING_AGENT_DIR`（`settings.json`、`models.json` 或 `auth.json`），容器退出后删除。
- `/work`、`/upstream/*`、`/shared`：节点私有目录 rw、祖先与项目共享目录 ro。

容器退出码与 `result.json` 共同决定节点结果：退出码非 0、`ok=false`、`stopReason=cancelled/refusal`、或成功退出却没有 `result.json` 都判 `failed`。审计只写一条会话摘要；用量写入 `usage_records`，transcript 路径随该行保存。

## 考虑过的选项

- **宿主侧 ACP 客户端 + Docker attach**：最贴近 spec §10.1 的流式接口，但当前 ContainerRunner 只有 create/start/wait/logs/stop/remove，需要新增 attach、流解复用、断线重连；M1 用不上实时 UI，收益低。
- **只在 API 进程内跑 pi**：省掉容器，但失去挂载隔离（ADR-0005），拒绝。
- **容器内客户端 + `/control` 文件契约**：选此；复用现有 ContainerRunner，测试可注入假 runner 与假 ACP 适配器，容器边界不变。

## 后果

- harness 镜像必须随镜像交付 ACP 客户端 SDK、适配器与 pi，版本固定（ADR-0009）；契约测试要覆盖 `result.json` 与 transcript 形状。
- API 不解析 transcript；它只存路径并提供只读查询。UI 的实时流式会话留到后续迭代。
- `result.json` 是信任边界：字段缺失时按失败处理，不把“没有结果”当成成功。
- 会话目录保留在数据卷 `harness-sessions/<run>/<node>/<session>/control`，便于审计与排障；临时 `/agent` 在每次执行后删除。
- 成本按 USD 记录；适配器给 `{amount, currency}` 时只接受 USD，其他币种记 null，避免混单位。
- 需要 Docker attach 的能力（实时插话、并发治理）在 #4 评估；取消已用 SIGTERM → ACP `session/cancel` 实现，不需要 attach（见 [ADR-0014](0014-harness-lifecycle-cancel-concurrency-preflight.md)）。
- `/agent` 与 `/control` 对容器内的 agent 进程可写（同一文件系统）；harness 在会话结束时总会覆盖 `result.json`。M1 接受该边界；若要防篡改，后续用独立用户或拆分挂载权限。
