# 智能体节点经 AgentRuntime 端口执行，容器由标签化 ContainerRunner 管理

> 状态：accepted（M1）；真实 pi 会话在 #3 接入，取消、并发与预检在 #4 落地。容器内会话与 `/control` 文件契约见 [ADR-0013](0013-in-container-pi-session-over-control-mounts.md)，生命周期见 [ADR-0014](0014-harness-lifecycle-cancel-concurrency-preflight.md)。

智能体节点的执行从协调器里的假 harness 逻辑抽出，只保留一个 **AgentRuntime** 端口（`execute(execution)` / `shutdown()`）。这是对规格 §10.1（`startSession`/`prompt`/`stream`/`cancel`/`usage`/`resume`）的有意收窄：M1 先固定“节点执行走端口”，会话级能力随 #3、#4 扩展。协调器负责状态迁移，执行器只把运行时结果映射成 `node.done` / `node.fail` 并写审计。平台默认使用 **ContainerAgentRuntime**：通过 **ContainerRunner** 启动 harness 容器，等其退出后用退出码判定结果；`AGENT_RUNTIME=fake` 只在测试与本地演示中显式启用，不是回退路径。ContainerRunner 只用最小 Docker HTTP 客户端访问 unix/npipe socket，不引入 dockerode；测试注入 transport，不依赖 Docker。

容器统一带 `cowoker.managed` / `run` / `project` / `node` / `kind` 标签。停止与删除按“先用标签列出、再按 container id 执行”两步完成，没有单独的按标签停止原语。API 启动时列出 `kind=harness` 的容器，停掉并删除 `run` 标签不在活跃运行（`running` / `paused` / `awaiting_decision`）里的那些；没有 `run` 标签的同样视为孤儿。编排器重启恢复时，先按 `run` + `node` 停掉并删除旧 harness 容器，确认删除成功后才把中断节点 `fail → retry`；列不出或删不掉就暂不重排。启动失败、停止超时和清理跳过都写审计。

## 考虑过的选项

- 保留协调器里的假 harness，生产再加分支：改动小，但“生产路径不会默认执行假 harness”无法保证，测试也会继续依赖进程内逻辑。
- 引入 `dockerode`：功能全（attach、流），但 M1 只需要 create/start/stop/wait/list/logs/remove；自己实现可把 transport 注入测试，后续 #3 需要 attach 时再评估。
- Docker 不可用时回退 fake：本地更顺，但会静默伪造生产中的智能体产出；拒绝。
- 启动时清理所有带标签的容器：会误杀未来的人工节点工作区容器；M1 只清 `kind=harness`。
- 重排中断节点时不检查旧容器：省一次列/停，但同一节点会有两个容器写同一目录（ADR-0008）；拒绝。

## 后果

- API 容器需要 `/var/run/docker.sock`（等价 root，ADR-0005 已接受）；Docker 不可用时 API 仍能启动，只是跳过清理并写 `container.cleanup.skipped`。若恢复时正在跑真实 harness 且 Docker 不可用，节点保持 `running`、暂不重排，等环境恢复后再重启 API。
- Docker 按宿主机路径解析 bind source；API 容器内的 `/data` 与卷在宿主机的挂载点不同时，必须设置 `DATA_HOST_DIR`。`NODE_ENV=production` 且 `AGENT_RUNTIME=container` 时，未设置会以可读错误拒绝启动；本地直接跑 API 或 fake 模式不需要。
- M1 的容器运行时只把 session brief 放进 `COWOKER_EXECUTION`、以退出码判定成功；**必需输出检查**属于 #7，`#3` 用 ACP 驱动 pi 时替换容器内的会话逻辑与完成判据。
- M1 只挂节点私有目录 rw 与祖先节点目录 ro；临时 harness 配置目录随 #2/#3 加入，项目共享目录 ro 随 #6 加入；ADR-0010 的空挂载遮蔽也随 #3 加入。
- 停止超时发生在关闭 API、清理孤儿容器与重启恢复三处；`#4` 的取消、并发上限与预检复用同一 runner 与标签。
- 假运行时的延迟仍由 `FAKE_HARNESS_DELAY_MS` 控制，重启恢复验证脚本保持可用。
