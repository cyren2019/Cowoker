# Cowoker v1 产品规格

> 状态：已确认并冻结（2026-12-09） · 最后更新：2026-12-09
> M0 实测补充：2026-12-10（见 [spikes/01-acp/RESULT.md](../../spikes/01-acp/RESULT.md)）
> 关联：[GLOSSARY.md](../../GLOSSARY.md) · [ADR-0001](../adr/0001-work-item-file-artifact-runtime.md) · [ADR-0002](../adr/0002-versioned-runs-and-return-rounds.md) · [ADR-0003](../adr/0003-plugin-boundary-and-executors.md) · [ADR-0004](../adr/0004-acp-harness-integration.md)

## 0. 一页摘要

Cowoker 是面向工控研发团队的本地部署协作平台。项目被建模为一条**版本化流水线**：节点是**工作项**，承担者是**成员**或 **agent 实例**；节点之间用**节点私有目录**、**项目共享目录**中的**交付物**交接；平台负责依赖门控、轮次、退回、权限、工作区、看板和审计。

v1 有四类节点：**人工节点**、**智能体节点**、**工具节点**、**判断节点**。一个项目只有一条流水线；一次运行绑定一个不可变版本；退回只重置目标及其下游，默认 3 轮后转人工裁决。

v1 是单组织、单机 Docker 部署，项目数据在本地 POSIX 盘；NAS/远程存储、LDAP/SSO、多租户、多流水线都不在 v1。

## 1. 目标与验收

### 1.1 目标

- 让一个人或一个 agent 的研发工作，都能被同一条流水线编排、追踪和审计。
- 人工节点可以挂几天，agent 节点可以跑几小时，工具节点可以等外部作业。
- 所有产出落在目录里，所有动作进审计，所有进度从节点状态投影出来。

### 1.2 v1 验收

一个工控项目能从建项目跑到交付：角色卡 → 流水线 → 运行 → agent 执行 → 人工提交 → 工具作业 → 判断分支 → 评审退回 → 第 2 轮 → 接管/终止 → 看板与审计全部可用。具体脚本见 §11。

## 2. 用户、角色与权限

### 2.1 角色

- **系统管理员**：全局；用户、角色卡预设、harness、工具插件、工作区预设、硬删除审批、全部审计；可维护任意项目的**项目凭据**（只写不读）。
- **项目负责人**：项目级；创建项目、成员与角色授予、流水线编辑/运行、派工、裁决、归档。
- **项目成员**：项目级；编辑自己的节点目录与共享目录、提交/重试自己名下节点、查看本项目看板。
- **Agent**：不是用户；权限来自节点沙箱策略；所有动作记在节点、运行与 agent 实例名下。

账号停用前必须转派其未完成的人工节点；停用后保留历史归属，不物理删除。

### 2.2 权限矩阵

| 动作 | 系统管理员 | 项目负责人 | 项目成员 |
|---|---|---|---|
| 创建项目 | ✓ 任意 | ✓ 自己成为负责人 | — |
| 管理项目成员 | ✓ | ✓ 本项目 | — |
| 授予/收回角色卡 | ✓ | ✓ 本项目 | — |
| 编辑流水线草稿 | ✓ | ✓ 本项目 | — |
| 运行/暂停/恢复/取消 | ✓ | ✓ 本项目 | — |
| 停止单个节点 | ✓ | ✓ 本项目 | — |
| 提交人工节点 | — | ✓ 自己名下 | ✓ 自己名下 |
| 重试失败节点 | ✓ | ✓ 本项目 | ✓ 自己名下 |
| 发起退回 | ✓ | ✓ 本项目 | ✓ 自己完成的评审节点 |
| 发起接管/加轮/终止裁决 | ✓ | ✓ 本项目 | — |
| 查看项目看板 | ✓ 全部 | ✓ 本项目 | ✓ 本项目 |
| 读节点目录 | ✓ 只读 | ✓ 只读 | ✓ 自己节点与祖先节点；其他不可见 |
| 写节点目录 | — | — | ✓ 自己名下的人工节点 |
| 写共享目录 | — | ✓ | ✓ |
| 读个人目录 | — | — | ✓ 自己 |
| 硬删节点目录 | ✓ 批准 | ✓ 发起 | — |
| 管理角色卡预设/生成 | ✓ | — | — |
| 管理 harness/模型/工具插件 | ✓ | — | — |
| 管理项目凭据（模型密钥，只写不读） | ✓ 任意项目 | ✓ 本项目 | — |
| 管理工作区预设 | ✓ | — | — |
| 查看审计 | ✓ 全部 | ✓ 本项目 | ✓ 自己节点摘要 |
| 归档项目 | ✓ | ✓ 本项目 | — |
| 删除项目 | ✓ | — | — |

说明：

- 管理员对研发文件内容只读，避免无痕修改产物；break-glass 通道放 v1.1。
- 管理员若同时是项目成员，按项目角色执行。
- 智能体节点的节点目录由 agent 在沙箱内写；成员只读。需要人工修改时走“接管”，不直接改 agent 的目录。
- “研发工程师”是**角色卡**名，不是权限角色。

## 3. 领域模型

### 3.1 概念关系（简化）

```mermaid
erDiagram
  ACCOUNT ||--|| MEMBER : has
  PROJECT ||--o{ PROJECT_MEMBERSHIP : has
  MEMBER ||--o{ PROJECT_MEMBERSHIP : joins
  PROJECT ||--|| PIPELINE : owns
  PIPELINE ||--o{ PIPELINE_VERSION : versions
  PIPELINE_VERSION ||--o{ NODE : contains
  NODE ||--o{ DEPENDENCY : upstream
  NODE ||--|| ROLE_BINDING : binds
  ROLE_BINDING }o--|| ROLE_CARD_VERSION : uses
  NODE ||--o| AGENT_INSTANCE : hosts
  PROJECT ||--o{ RUN : runs
  RUN ||--o{ ROUND : contains
  RUN ||--o{ NODE_RUN_STATE : tracks
  NODE ||--o{ NODE_RUN_STATE : instantiated_as
  RUN ||--o{ RETURN : records
  PROJECT ||--o{ MEMORY_ENTRY : owns
  NODE ||--o{ MEMORY_ENTRY : owns
  TOOL_PLUGIN ||--o{ OPERATION : exposes
  OPERATION ||--o{ EXTERNAL_JOB : executes
```

### 3.2 核心对象

| 对象 | 关键字段 | 约束 |
|---|---|---|
| Account | id, username, displayName, status | 用户名全局唯一；停用不删除 |
| Member | id, accountId, personalDir | 与 Account 1:1；跨项目 |
| Project | id, name, ownerId, status, storageRoot | 一个项目一条流水线 |
| ProjectMembership | projectId, memberId, projectRole, grantedCardIds | (project, member) 唯一 |
| RoleCard | id, name, currentVersionId, retired | 仅管理员管理 |
| RoleCardVersion | cardId, version, goal, process, inputs, outputs, artifactSpecs, agentProfile | 发布后不可变 |
| RoleGrant | projectId, memberId, cardId, grantedBy | 项目级授权 |
| RoleBinding | nodeId, cardVersionId, overrides | 一个节点一张卡 |
| Pipeline | projectId, draft, currentVersionId | 一项目一条 |
| PipelineVersion | id, version, nodes, edges | 运行绑定后不可变 |
| Node | id, type, name, roleBinding, assignee, deadline, config | 四类之一 |
| Dependency | fromNodeId, toNodeId | 无环 |
| Run | id, projectId, pipelineVersionId, status, currentRound, configSnapshot | 一项目一活跃运行 |
| Round | runId, number, startedAt | 退回产生新轮 |
| NodeRunState | runId, nodeId, round, status, attempt, sessionId | 同一节点单飞 |
| Return | runId, round, fromNodeId, toNodeId, reason | 目标是祖先 |
| Artifact | nodeId, round, path, hash, size | 路径在节点目录内 |
| MemoryEntry | scope, scopeId, key, status, title, body, source | 同 key 一条现行 |
| ToolPlugin | id, name, version, operations, permissions | 版本固定到节点 |
| Operation | id, pluginId, inputSchema, outputSchema, executor | 一个工具节点一个 operation |
| ExternalJob | nodeRunStateId, operationId, externalId, status | 可取消 |
| Harness | id, name, protocol, command, env, defaultModel | v1 仅 ACP |
| ModelProvider | id, name, endpoint, keyRef, models, price | 密钥只写不读 |
| AgentInstance | id, nodeId, harnessId, modelId | 随节点存在 |
| Notification | id, recipientId, type, projectId, payload, readAt | 站内 |
| AuditRecord | id, actor, action, target, before, after, at | 仅追加 |
| UsageRecord | id, runId, nodeId, harnessId, modelId, tokens, cost | 按节点/运行/项目汇总 |

### 3.3 不变量

- 一个项目只有一条流水线；一个流水线版本不可变。
- 一次运行绑定一个流水线版本与一份生效配置快照。
- 一个人工节点只绑定一张角色卡版本；成员只能在持有该卡时被派工，除非有代理记录。
- 一个节点同时最多一个进行中的尝试；一个项目同时最多一个活跃运行。
- 交付物路径必须在节点目录内；工具执行器返回的路径同样受限。
- 同一记忆键在同一作用域内最多一条“现行”条目。
- 角色卡版本发布后不可变；节点绑定版本，不随卡更新漂移。

## 4. 流水线模型

### 4.1 草稿与版本

- 负责人编辑草稿（节点、边、配置）。
- 点击运行：若草稿有改动，平台生成新**流水线版本**并把草稿标为干净；若无改动，复用当前版本。
- 运行中改草稿不影响已运行的快照；下次运行才生效。
- 版本号单调递增；旧版本可查看，但不能在其上继续编辑。

### 4.2 节点类型

| 类型 | 承担者 | 配置 | 完成判据 |
|---|---|---|---|
| 人工节点 | 成员 | 角色卡版本、承担者、deadline、输出声明 | 成员提交且必需输出存在 |
| 智能体节点 | agent 实例 | 角色卡版本、harness/模型/prompt/沙箱/技能/harness 插件覆盖、输出声明 | harness 正常结束且必需输出存在 |
| 工具节点 | 平台执行器 | 工具插件 + operation、输入映射、输出声明、超时 | 执行器成功且产物取回 |
| 判断节点 | 平台 | 公式或 agent 评估配置、分支映射 | 求值完成并选定分支 |

### 4.3 输出声明

- 每个节点有 `outputs: [{name, glob, required}]`；默认取角色卡版本的 `artifactSpecs`，负责人可按节点覆盖。
- 完成检查：所有 `required` glob 至少匹配一个文件；可选输出缺失不阻塞。
- 没有声明输出的节点，提交时必须填写文字结论。
- 工具节点以执行器返回的产物清单为准，平台校验路径与 `required`。

### 4.4 输入与变量

- 人工/智能体节点的“输入”是上游节点目录与共享目录中的文件；依赖门控只保证上游完成，不解析内容。
- 工具节点的输入 = 节点表单静态参数 + 显式产物引用（`nodes/{id}` 或 `shared/` 下的路径/glob）。
- 判断节点的公式变量命名空间：
  - `nodes.{nodeId}.status`、`.round`、`.assignee`
  - `nodes.{nodeId}.result.{path}`（仅工具节点 JSON 输出）
  - `env.{key}`（节点配置的常量）
- 不解析任意文件正文；需要结构化数据时，让工具节点输出 JSON。

### 4.5 判断与跳过

- 判断节点求值后选一条出边；未选中的下游节点及其后代标记 `skipped`。
- 汇聚规则：一个节点在所有依赖为 `done` 或 `skipped`、且至少一个依赖为 `done` 时就绪；全部依赖 `skipped` 时自身 `skipped`。
- 判断失败（公式错误、agent 评估超时/不合 schema）→ 节点 `failed`，不静默走默认分支。
- 公式使用受限表达式（比较、布尔、算术、字符串相等），禁用 I/O、循环与任意函数调用。

### 4.6 运行前校验

- 至少一个节点；无环。
- 所有人工节点有承担者，且承担者持有对应角色卡（或存在代理记录）。
- 所有智能体节点的 harness/模型可用。
- 所有工具节点的插件与 operation 已安装且版本存在。
- 所有判断节点有可求值的配置。
- 项目存储根可写。

### 4.7 项目复制

创建项目时可从现有项目复制：流水线、角色授予、目录骨架；不复制运行历史、记忆、审计与通知。v1 不做独立模板库。

## 5. 执行模型

### 5.1 运行状态

```
running ──暂停──▶ paused ──恢复──▶ running
running ──无路可走/退回超限──▶ awaiting_decision ──加轮/接管──▶ running
running ──全部 done/skipped──▶ completed
running/paused/awaiting_decision ──取消──▶ cancelled
```

- `completed` 与 `cancelled` 是终态。
- 一个项目同时最多一个活跃运行（`running`/`paused`/`awaiting_decision`）。
- “无路可走”= 没有 `ready`/`running`/`waiting_external` 节点，且存在 `failed`（不可重试）或超限的退回目标。（#4/ADR-0014 补充：节点被取消后若没有其他可推进节点，同样进入裁决。）
- 取消会终止所有会话与外部作业；已完成节点保留。
- 暂停只停止调度新就绪节点；运行中的节点跑完当前回合后停下。

### 5.2 节点状态

```
blocked ──依赖满足──▶ ready ──调度/开始──▶ running ──▶ done
                                      ├──▶ waiting_external ──▶ done/failed
                                      └──▶ failed ──重试──▶ ready
ready/running ──停止/取消──▶ cancelled
blocked/ready ──分支未选中/上游跳过──▶ skipped
done ──退回──▶ blocked/ready（新轮次）
```

- 人工节点：`ready`（待办）→ 成员点“开始处理”→ `running`（进行中）→ 提交 → `done`。
- 智能体节点：`ready` → `running`（harness 会话）→ `done`/`failed`。
- 工具节点：`ready` → `running`（提交）→ `waiting_external` → `done`/`failed`。
- 判断节点：`ready` → `running`（求值）→ `done`（选分支）/`failed`。
- 就绪节点超过并发上限时保持 `ready`，界面显示排队位置；不新增状态。
- 节点失败不会自动重试；负责人或承担者可手动重试。失败节点阻塞其下游，其他分支继续。

### 5.3 并发与排队

- 全局默认：4 个 agent 会话、8 个外部作业；项目默认：2 个 agent 会话；管理员可调。
- 人工节点不占并发。
- 不同项目可同时运行，按全局上限公平排队（先就绪先调度）。
- 同一节点单飞；重试在上一尝试结束后才允许。

### 5.4 会话与上下文

- 每个智能体节点每个轮次一个 **session**；跨轮不复用；跨运行不复用。
- 会话由平台组装 **session brief**：节点与角色卡、项目/运行/轮次、上游产物清单、项目记忆“现行”条目、节点记忆、退回包、输出声明、沙箱策略、harness/模型配置。
- 会话 transcript 按会话落盘（`transcript.jsonl` + 聚合的 `transcript.md`），工具调用按 `toolCallId` 聚合；审计只写会话摘要、用量与 transcript 路径，不逐条建行。负责人/管理员可在智能体节点的对话窗插话，消息进入同一会话。人工节点的对话窗是工作区助手（见 §6）。
- session id 持久化；编排器重启后在同一轮次内可恢复。

### 5.5 完成判据

- 人工节点：提交 + 必需输出存在（或文字结论）。
- 智能体节点：harness 正常结束 + 必需输出存在；异常/缺失 = failed。
- 工具节点：执行器成功 + 产物取回 + 必需输出存在。
- 判断节点：求值成功并写出判断交付物（含 `pass` 与理由）。
- 节点 `done` 只表示该节点完成；是否通过评审由后续评审节点决定。

### 5.6 退回

- 退回由人工节点在提交时选择“退回”，或由判断节点触发。
- 目标必须是祖先；只重置目标及其后代；独立分支保持完成。
- 退回前若目标的后代有运行中节点，先停止这些节点并记录；然后开启新轮次。
- 每轮开始时：
  1. 把节点目录整体复制到 `.rounds/{round}/`（只读快照）。
  2. 从工作区根删除声明的产物；根只保留非交付物的辅助文件。
  3. 生成**退回包**：退回说明、上一轮产物路径与哈希、目标节点记忆。
- 同一节点每个运行最多被退回 3 次（可配置）；第 4 次进入 `awaiting_decision`。

### 5.7 失败、裁决与接管

- 节点失败：可重试（同一轮），或等待负责人处理。
- 运行进入 `awaiting_decision` 的触发：无路可走、退回超限、接管请求。
- 负责人三选一：
  - **加一轮**：该节点退回预算 +1（每次裁决最多 +1），运行回到 `running`。
  - **接管**：当前运行中把智能体节点临时改为人工节点，指派给持卡成员；草稿不变；运行结束后可决定是否永久改类型。
  - **终止**：运行 `cancelled`，已完成节点保留。
- 所有裁决进审计。

### 5.8 工具作业

- 工具节点提交 operation 后，执行器返回 `completed` 或 `accepted + jobId`。
- `accepted` 时节点 `waiting_external`；平台按退避轮询，超时 = `failed`，可取消。
- 产物：子进程直接写节点目录；HTTP 执行器返回可下载 URL，平台校验哈希后落盘。
- 没有任意 HTTP 节点；临时调用装“HTTP 插件”，域名白名单由管理员配置。

## 6. 工作区

- 每个节点一个 code-server 容器，打开即启动，闲置 10 分钟回收；上限由管理员配置。
- 挂载：
  - 节点私有目录：读写（只有承担者成员可写；负责人/管理员只读；其他成员不可见）。
  - 上游节点目录：只读（当前节点的祖先，用于读取输入；排除 `.cowoker/`）。
  - 项目共享目录：读写（项目成员，含负责人）；只读（管理员）。
  - 个人工作目录：读写（仅该成员）。
  - `.rounds/`：只读，顶部轮次选择器切换。
- M0 实测：4 个空闲实例 2.5s 健康、各约 59 MiB；镜像 4.149.1；login/app 无 X-Frame-Options/frame-ancestors，但必须同源反代以携带 `SameSite=Lax` cookie。
- M0 实测：共享目录直接 bind mount 是 last-write-wins，无文件系统级锁；乐观锁需文件服务或保存后冲突检测。
- 右侧对话窗由平台渲染：智能体节点连接该节点的 ACP 会话；人工节点连接成员级的**工作区助手**（默认模型由管理员配置，非流水线承担者）。运行中可插话；历史消息与工具调用可折叠。
- 工作区助手：绑定成员的对话助手，可读当前节点目录、上游节点目录与共享目录、项目记忆“现行”条目；它不是流水线承担者，产出由成员手动落到文件；用量记在该成员名下。
- 人工节点：`ready` 显示“开始处理”，点击后 `running`；提交时校验输出；可附文字结论；可发起退回。
- 智能体节点：负责人/管理员可查看会话与产物；普通成员默认不可见（待确认）。任何人不能编辑智能体节点目录（避免与 agent 并发写）；需要人工修改时走接管或新节点。
- 工作区预设：v1 一份全局 code-server 配置（镜像、扩展、settings.json、快捷键），管理员维护；按角色卡覆盖放 v1.1。

## 7. 系统区

### 7.1 角色卡

- 列表、版本、预览；新建/编辑 = 新版本；下架 = retire（已绑定节点继续用旧版本）。
- 字段：目标、工作内容、输入、输出、`artifactSpecs`、可选 agentProfile（harness/模型/prompt/沙箱/技能/harness 插件）。
- 一键生成：仅管理员；输入名称/职责/示例，输出草稿；人工确认后发布 v1；审计。
- 角色授予：负责人在项目内把卡授予成员；可多张。
- 技能与 harness 插件在系统区登记、版本化，由角色卡引用；具体装配形态按 harness 适配。

### 7.2 Harness 与模型

- Harness 注册（ACP）：名称、启动命令、环境变量、默认模型、能力开关。
- 模型提供方：endpoint、模型列表、密钥引用、单价；密钥只写不读，永不下发工作区。M1 起模型密钥按**项目 + provider** 存储为**项目凭据**，由项目负责人或系统管理员维护（ADR-0011）。
- 节点选模型：角色卡默认 + 节点覆盖；只能从已批准列表选。
- 用量：token、时长、成本估算；按节点/运行/项目汇总；软告警，不硬拦截。
- M0 实测：ACP 的 `usage_update` 提供 used/size/cost；Claude Agent 单会话基线约 27k tokens，短回合成本约 $0.13–0.22。
- DSH：通过 openma-ai/deepseek-harness-acp 适配器接入；接入前验证流式、取消、用量。

### 7.3 工具插件

- 管理员安装/升级/停用；版本固定到节点；升级需显式操作。
- manifest 见 §10.2；密钥引用由系统注入。
- 插件操作失败、超时、产物缺失都进审计。

### 7.4 工作区预设

- 全局一份；可后续扩展为按角色卡。

### 7.5 日志与审计

- 事件：运行/轮次/节点状态、派工、退回、裁决、接管、插件/卡片/模型/密钥变更、登录。
- Agent transcript 与工具调用保存；文件只记路径与哈希。
- 查看权按 §2.2；默认保留 90 天，项目归档后随项目保留；密钥/token 打码。
- 审计表只追加，可导出 CSV。

## 8. 看板与指标

### 8.1 管理员看板

- 项目组合：状态、当前轮次、进度、逾期节点、活跃运行、agent 成本（本月）。
- 项目详情：甘特图、节点状态、成员/agent 指标。
- 可创建项目、归档、进入项目。

### 8.2 员工看板

- 我的节点：待办（ready）、进行中（running/waiting_external）、已完成（done），跨项目。
- 卡片显示项目、轮次、deadline、角色；点击直达工作区/节点目录。
- 逾期标红；不自动改状态。
- deadline 以服务器本地时区当日 23:59 计。

### 8.3 指标口径

| 指标 | 口径 |
|---|---|
| 项目进度 | `done / max(1, 总节点 - skipped)`，按当前轮次 |
| 员工按时完成率 | 有 deadline 的人工节点中 `doneAt <= deadline` 的比例 |
| 员工平均周期 | 人工节点 `doneAt - readyAt` 的平均 |
| 员工被退回次数 | 目标节点属于该成员的退回次数 |
| Agent 成功率 | `done / (done + failed)` 的尝试数 |
| Agent 平均时长 | 会话开始到节点 done 的平均 |
| Agent 成本 | usage 汇总（token × 单价） |
| 逾期节点 | `now > deadline` 且未 done |

### 8.4 通知

- 即时：派工、退回、失败、裁决、deadline 前 1 天、逾期。
- 聚合：agent 完成、外部作业完成 → 按项目每小时一条。
- 渠道：站内收件箱；成员可按项目静音或“仅关键事件”；负责人收项目摘要。

## 9. 存储、部署与安全

### 9.1 目录布局

```
/data/
  members/{memberId}/                     # 个人工作目录
  projects/{projectId}/
    shared/                               # 项目共享目录
    nodes/{nodeId}/
      (工作区根，当前轮)
      .rounds/{round}/                    # 只读轮次历史（整目录快照）
      .cowoker/memory/                    # 节点记忆的显式写入点
    archive/{nodeId}/                     # 归档节点目录（只读）
```

- 路径用 id，不用角色名；角色/类型是元数据。UI 按类型与角色分组。
- 节点创建时建立目录；删除节点 = 释放运行时 + 目录移入 archive；硬删需管理员批准。
- 若节点仍被活跃运行引用，只从草稿移除，运行时释放与归档等运行结束后执行。
- 存储根每项目可配；v1 只支持本地 POSIX 路径；NAS/远程后续。
- 配额与备份：默认不限额；管理员可配；备份见 §9.3。

### 9.2 项目生命周期

- 创建：管理员或负责人；可空白或复制现有项目（§4.7）。
- 归档：负责人可归档；归档前必须结束或取消活跃运行；归档后只读、工作区不可打开；管理员可恢复。
- 删除：仅管理员；必须先归档，保留 30 天后可硬删；硬删前可导出；运行历史与目录一并删除。
- 移除成员：负责人可移除；其名下未完成人工节点必须先转派，否则阻止。

### 9.3 部署

Docker Compose 单机：

- `web`（前端）、`api`、`orchestrator`、`worker`、`postgres`、`redis`。
- 前端与后端都容器化：`web` 用 nginx 提供构建产物并反代 `/api`；开发环境同样用 Compose（dev profile 挂载源码热更新）。
- `workspace`：按需启动 code-server 容器（每节点一个）；镜像固定 4.149.1（M0 实测）。
- runner 容器：由工具插件定义，worker 启动；或外部 HTTP 服务。
- 反向代理与 TLS 由部署方提供。
- 单组织；不做多租户。
- 备份：Postgres 每日 dump + 文件卷快照；默认保留 14 天。

### 9.4 安全

- 路径逃逸：所有文件服务与执行器做路径 jail；容器只挂载允许的目录。
- 密钥：加密存储；主密钥来自环境变量；不写日志、不进工作区。
- 隔离：agent 容器与工具 runner 分属不同网络策略；外部 HTTP 插件域名白名单。
- 离线：所有镜像/插件可离线导入；仅模型端点与白名单外部服务出网。
- 审计：只追加表；导出 CSV。

## 10. 接口边界

### 10.1 端口

- **AgentRuntime**：`startSession(nodeRun, brief, profile)`、`prompt`、`stream`、`cancel`、`usage`、`resume`。v1 实现 = ACP 客户端 + harness 进程。
- **Executor**：`submit(operation, input, workspace)` → `completed | accepted(jobId)`；`poll(jobId)`；`cancel(jobId)`。实现 = subprocess 或 HTTP。
- **StorageBackend**：`projectRoot`、`snapshotRound`、`archiveNode`、`deleteNode`；v1 = 本地 POSIX。
- **WorkspaceRuntime**：`open(node, member)`、`close`、`status`；v1 = code-server 容器。
- **Notifier**、**AuditLog**、**UsageMeter**。

### 10.2 工具插件 manifest v1

```yaml
id: openfast.run
name: OpenFAST 仿真
version: 1.2.0
operations:
  - id: run-case
    name: 运行工况
    inputSchema: { ... }        # JSON Schema
    outputSchema: { ... }
    executor:
      type: http                # subprocess | http
      endpoint: https://lab-runner.local/openfast
      timeoutSeconds: 7200
    artifacts:
      - name: results
        path: results/
        required: true
    secrets: [OPENFAST_TOKEN]
permissions:
  network: [lab-runner.local]
  filesystem: [node, shared]
```

- 一个工具节点只绑定一个 operation。
- 子进程执行器把产物直接写到节点目录；HTTP 执行器返回可下载 URL，平台校验哈希后落盘。
- 异步：`accepted + jobId`；平台轮询；超时或取消都进审计。
- M0 实测（spike 04）：subprocess/HTTP、202+poll、超时/取消、SHA-256、路径 jail、密钥注入均通过；子进程 stdout 必须是单个 JSON，日志走 stderr。

### 10.3 ACP 能力期望

- 创建会话（cwd = 节点目录；祖先节点目录与共享目录只读挂载，排除 `.cowoker/`）、发送 prompt、流式消息/工具更新、取消、权限请求、用量。
- 权限请求按沙箱策略自动应答；超出策略 = 拒绝并通知负责人。
- M0 实测：适配器默认会话模式是 `auto`；平台必须显式切换到 `default`，且永不暴露 `bypassPermissions`。
- 恢复：同一轮次内可用 session id 恢复；跨轮不复用。
- 模型选择可选；缺失时用 harness 默认。
- 能力缺失时降级并在 UI 标注，不假装支持。

### 10.4 外部调用

- 所有外部调用经工具插件；不允许任意 URL 节点。
- 认证：插件声明的密钥引用；平台注入 header/env。
- 超时、重试、幂等键由插件声明；平台默认不自动重试有副作用的操作。

## 11. V1 验收脚本（风电控制项目）

1. 管理员创建四张角色卡（研发/测试/仿真/项目经理）、注册 Claude Code 与 Codex harness、录入模型密钥、安装 bash/python/OpenFAST 三个工具插件、设置全局工作区预设。
2. 负责人创建“风电控制算法研发”，从空白或复制模板；建流水线：准备仿真输入（agent）→ 执行载荷仿真（人工）→ 汇总载荷结果（agent）→ 工程评审（人工）；另有核对工况（人工）并行；评审→仿真 的退回。
3. 负责人授予成员卡片、派工、设 deadline、运行。
4. 准备输入 agent 通过 ACP 运行，写 `case-matrix.yaml`；完成检查通过。
5. 仿真人工节点进入待办；林澈打开工作区，开始处理，提交作业编号与结果；节点完成。
6. 汇总 agent 运行，读取仿真产物，写分析摘要；工程评审与核对工况并行；独立分支完成后保持。
7. 评审节点退回仿真：轮次 2；只重置仿真及其下游；轮次历史可查；退回包注入。
8. 仿真节点在第 2 轮完成；评审通过；运行完成。
9. 看板显示进度、甘特、员工/agent 指标；通知与审计可查。
10. 删除“核对工况”节点：运行时会话释放，目录归档；硬删除需管理员批准；活跃运行快照不受影响。

## 12. 非目标（v1 不做）

- 多组织/SaaS 多租户；LDAP/SSO（v1.1）。
- 一项目多流水线；独立模板库（复制项目足够）。
- NAS/远程对象存储（仅预留 storageRoot）。
- 实时协同编辑/CRDT；共享目录用冲突检测而非实时合并。
- 向量记忆/自动摘要；记忆靠显式提议与 key 收敛。
- 任意 HTTP 节点；无插件的外部调用。
- 平台内安装 MATLAB/OpenFAST；只接 runner/HTTP。
- 邮件/ webhook / IM 通知。
- 硬预算拦截；只记账与告警。
- 按角色卡的工作区扩展覆盖（v1.1）。
- 移动端、国际化、计费、插件市场。
- 一个节点多个 agent；多 agent = 多节点。

## 13. 风险与开放项

- **ACP 适配器能力参差（尤其 DSH）**：流式/取消/用量可能缺失。接入前做能力探测；缺失功能降级并标注。
- **每节点 code-server 密度**：内存与启动延迟。闲置 10 分钟回收；全局上限；监控。
- **共享目录乐观锁与直连挂载冲突**：code-server 直写挂载盘时难以拦截写。先实现“保存后冲突扫描/提示”；若要严格 ETag，需要前置文件服务。
- **长作业/孤儿进程**：作业超时、取消、worker 重启清理。
- **记忆注入上下文成本**：项目记忆 4k、节点记忆 2k token 上限（待定）；按 key/recency 截断。
- **大产物**：单作业上限（待定）；分片或外部 URL。
- **Windows 实验机**：无法容器化；作为外部 HTTP runner 接入。
- **角色卡 output 是自然语言**：无法校验；v1 增加 `artifactSpecs` glob。
- **Harness 插件形态不一**：v1 明确支持 skills + MCP 配置；其余按 harness 适配。
- **管理员 break-glass**：v1 只读；v1.1 加审计通道。
- **人类节点“开始处理”动作**：多一次点击；可改为首次编辑自动进入进行中。
- **容量假设**：待确认（见 §14）。

## 14. 确认记录

2026-12-09，以下默认全部确认：

1. 容量按 50 用户、20 活跃项目、4 并发 agent 会话、8 外部作业设计；部署规格据此留余量。
2. 人工节点采用显式“开始处理”按钮，点击后从待办变进行中。
3. 管理员对研发文件只读；break-glass 通道放 v1.1。
4. 共享目录接受“保存后冲突检测”降级；严格 ETag 待文件服务。
5. Harness 插件 v1 按 skills + MCP 配置起步，其余形态按 harness 适配。
6. 角色卡增加 `artifactSpecs`（glob），作为输出校验依据；节点可覆盖。
7. 日志保留 90 天；节点硬删保留 30 天；项目归档后随项目保留。
8. DSH 适配器作为 v1 接入目标之一（排在 Claude Code、Codex 之后），接入前做能力探测。
9. Agent 节点的会话与目录默认对普通成员不可见，仅负责人/管理员；产物通过共享目录发布。
10. 人工节点工作区做“工作区助手”：成员级、非流水线承担者、可读当前节点与共享目录。
