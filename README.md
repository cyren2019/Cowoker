# Cowoker

面向工控研发团队的本地部署协作平台。项目是一条版本化流水线，节点是工作项；人工节点与智能体节点通过节点私有目录中的交付物交接。

当前仓库处于 **M2（闭环与工具）**：在 M1 的骨架与最小闭环之上，已打通退回/轮次/退回包、等待裁决与加轮/接管/终止、运行控制 UI、工具节点（subprocess/HTTP、异步作业与跨 API 重启恢复）、判断分支、节点删除归档与项目生命周期，以及 Windows 外部 HTTP runner 示例。v1 验收脚本 §11 第 4–8 步与“外部作业跨重启收敛”由 `npm run e2e:m2` 自动验证；第 1–3 步所需的角色卡/插件/成员授予按脚本策略预置（系统区 UI 在 M3，见 [M2 出口检查表](docs/product/m2-acceptance.md)）。看板/记忆/通知在 M4。

- 设计文档：[v1 规格](docs/product/v1-spec.md) · [实施计划](docs/product/v1-implementation-plan.md) · [M1 出口检查表](docs/product/m1-acceptance.md) · [M2 出口检查表](docs/product/m2-acceptance.md) · [术语表](GLOSSARY.md)
- 关键决策：[ADR](docs/adr/)

## 容器快速启动

前置：Docker 与 Docker Compose；若 Docker 只在 WSL 中可用，在 WSL 里执行同样的命令。

```bash
cp infra/.env.example infra/.env
# 编辑 infra/.env，设置 POSTGRES_PASSWORD、ADMIN_PASSWORD 与 COWOKER_SECRET_KEY（均不要使用示例值）
# 主密钥生成：node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
docker compose -f infra/docker-compose.yml up -d --build --wait
```

打开 <http://localhost:8080>，用 `admin` 与 `infra/.env` 中的 `ADMIN_PASSWORD` 登录。

- `.env.example` 默认是**本地演示**：`NODE_ENV=development` + `AGENT_RUNTIME=fake`，智能体节点执行假 harness，不需要 Docker 镜像或模型凭据。生产环境（`NODE_ENV=production`）会拒绝 fake；已有的 `infra/.env` 若仍在用 fake，请补上 `NODE_ENV=development` 或切换到真实 harness。
- 真实 pi harness：先 `npm run build:harness` 构建 `cowoker/harness-pi:1.9.0`，再把 `AGENT_RUNTIME` 设为 `container`、`NODE_ENV` 设为 `production`，并设置 `DATA_HOST_DIR`（数据卷在 Docker 宿主机上的路径）；项目负责人/管理员在项目设置里填写对应 provider 的模型凭据。
- API 通过 `/var/run/docker.sock` 按标签管理 harness 容器；API 启动时会清理没有活跃运行引用的孤儿容器。
- `postgres` 与 `api` 只绑定 `127.0.0.1`，对外入口只有 web 的 `8080`。
- 管理员密码由 `ADMIN_PASSWORD` 管理：API 每次启动会把 `admin` 的密码同步为该值。
- 部署在 HTTPS 反向代理之后时，将 `COOKIE_SECURE=true`。
- 数据卷：`cowoker-pg`（数据库）与 `cowoker-data`（节点工作目录）。

`infra/.env` 已被 git 忽略，**不要提交**。

## 真实 pi harness

镜像定义在 [infra/harness](infra/harness/)：pi `1.9.0` + `pi-acp@0.0.36`，版本固定。

```bash
npm run build:harness   # docker build -t cowoker/harness-pi:1.9.0 infra/harness
```

启用真实执行：

```dotenv
NODE_ENV=production
AGENT_RUNTIME=container
HARNESS_IMAGE=cowoker/harness-pi:1.9.0
AGENT_CONCURRENCY_GLOBAL=4
AGENT_CONCURRENCY_PROJECT=2
TOOL_CONCURRENCY_GLOBAL=8
# docker volume inspect infra_cowoker-data --format '{{ .Mountpoint }}'
DATA_HOST_DIR=/var/lib/docker/volumes/infra_cowoker-data/_data
```

项目负责人/管理员在项目设置中填写模型凭据。角色卡的 `agentProfile.model` 用 pi 的 `provider/model` 格式（如 `deepseek/deepseek-flash`），provider 前缀决定使用哪条项目凭据：

- `api_key`：平台内置 `deepseek`、`openai` 的接入配置，生成临时 `models.json`。
- `auth_json`：原样写入临时 `auth.json`，用于其他 provider。

内置接入暂不带模型单价，因此 usage 始终记录 token，成本只在适配器上报时记录（当前可能为空或 0）。

每个智能体节点启动一个容器：节点私有目录可写、祖先节点目录与项目共享目录只读、临时配置目录只挂给该容器；项目 `.pi/` 与 `AGENTS.md`/`CLAUDE.md` 由包装器和空挂载双重遮蔽（ADR-0010）。会话的 `transcript.jsonl`/`transcript.md` 与 `result.json` 落在数据卷的 `harness-sessions/` 下，transcript 路径随用量记录保存。缺角色卡、缺 provider 凭据、模型格式错误、harness 异常都会让节点 `failed` 并给出可读原因。

查询接口：

- `GET /api/runs/:id/usage`、`GET /api/runs/:id/nodes/:nodeId/usage`
- `GET /api/runs/:id/nodes/:nodeId/transcript`

## 节点工作区（code-server）

人工节点的承担者点“开始处理”（节点 `running`）后，可以在工作区页打开该节点的 code-server IDE，编辑**节点私有目录**并在同一个页面提交。每个节点一个 `codercom/code-server:4.149.1` 容器：

- 打开时按需启动，API 等到 code-server 接受 HTTP 后才返回，页面经 `/workspace/{projectId}/{nodeId}/` 同源反代。路径带 `projectId`，因为节点 id 只在项目内唯一。
- 反代由 web 容器的 nginx 完成；`auth_request` 调 `/api/workspace-auth`，校验会话、承担者身份与节点 `running`，WebSocket 可用；直接刷新时由首个 `auth_request` 重新启动容器。
- 容器不发布端口；只把节点私有目录挂成读写、祖先节点目录挂成只读（`.cowoker/` 被空目录遮蔽），`.rounds/` 只读，项目共享目录读写。
- 闲置 10 分钟回收（IDE 页打开期间每 5 分钟发一次心跳）；全局同时运行上限 8（`WORKSPACE_LIMIT`），超限的打开请求返回 409；提交成功后立即停止容器。
- 项目负责人/系统管理员不打开 IDE，通过文件 API `GET /api/projects/:projectId/nodes/:nodeId/files` 只读查看；成员可读自己节点的祖先节点；写只允许承担者；未派工成员返回 403。

首次使用前拉取镜像（API 不会自动拉取）：

```bash
docker pull codercom/code-server:4.149.1
```

工作区容器加入与 web/nginx 相同的 Docker 网络（compose 固定为 `cowoker`，可用 `WORKSPACE_DOCKER_NETWORK` 覆盖）；从旧版本升级时 `docker compose up -d` 会创建该网络并重建 api/web 容器。Vite 开发入口（`npm run dev:web`）不反代 `/workspace`，打开 IDE 请用 compose 的 web 入口（`http://localhost:8080`）。

## 项目共享目录与冲突基线

每个项目创建时建立 `data/projects/{projectId}/shared/`。成员在工作区里读写，智能体节点只读挂载；平台另有文本入口（ADR-0007，保存后冲突检测，不做文件锁）：

- `GET /api/projects/:projectId/shared/files`、`GET /api/projects/:projectId/shared/file?path=`
- `PUT /api/projects/:projectId/shared/file`（`{ path, content }`）：项目成员（含负责人）可写并写审计；管理员若不是项目成员则只读，若同时是成员则按项目角色执行（v1-spec §2.2）；单文件上限 1 MiB。
- `GET /api/projects/:projectId/shared/changes`：返回“自你打开工作区后已变化”的文件。

成员打开工作区时记录自己的**共享目录基线**（文件内容指纹；平台写入会同步推进写入者自己的基线，首次平台写入也会建立基线）。提交人工节点时，若共享目录相对基线有变化，`POST /api/runs/:id/nodes/:nodeId/submit` 返回 409 并在 `files` 中列出变化文件；客户端展示后带 `confirmSharedChanges: true` 重试即放行，并写 `shared.conflict.confirmed` 审计。扫描忽略 `.cowoker/`，文件数上限 2000、目录深度上限 8；扫描失败只写审计，不阻止提交。

## 本地开发

```bash
npm install
# 终端 1：只用 Compose 起 Postgres
docker compose -f infra/docker-compose.yml up -d postgres --wait

# 终端 2：API
export DATABASE_URL=postgres://cowoker:<POSTGRES_PASSWORD>@127.0.0.1:5433/cowoker
export ADMIN_PASSWORD=<至少 8 位>
# 首次生成一个 32 字节 hex 主密钥并保存，之后固定复用（重新生成会让已存凭据无法解密）：
#   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
export COWOKER_SECRET_KEY=<64 位 hex>
# 本地演示用假 harness；不设则默认 container（需要 harness 镜像）
export AGENT_RUNTIME=fake
npm run dev:api

# 终端 3：Web（Vite 代理 /api 到 127.0.0.1:3001）
npm run dev:web
```

访问 <http://localhost:5173>。

`npm run dev:api` 启动前会检查 3001：被占用时打印占用进程并退出，避免旧进程继续用旧代码服务；清理后重启用 `npm run dev:api -- --force`。

## 验证

```bash
npm run check          # 类型检查（api + web）+ 全部测试（含 harness 契约测试）
npm run build          # API tsc + Web Vite
npm test               # 运行状态机、运行时、凭据、用量与服务单测
npm run test:harness   # 只跑 harness 会话契约测试
ADMIN_PASSWORD=<与 API 一致> npm run smoke
# 打容器入口：API_BASE=http://127.0.0.1:8080/api ADMIN_PASSWORD=... npm run smoke
# M2 验收（自带 API 与示例 runner；需要一个可连接的 Postgres）
DATABASE_URL=postgres://cowoker:<密码>@127.0.0.1:5433/cowoker ADMIN_PASSWORD=... npm run e2e:m2
```

`npm run check` 由 `.githooks/pre-commit` 在提交前执行；新克隆后运行一次 `git config core.hooksPath .githooks`。

冒烟覆盖 **agent → 人工 → agent** 完整闭环：未登录拒绝、登录/会话、项目与流水线、环校验、单活跃运行、模型凭据只写不读与 provider 校验、根 agent 自动执行、人工开始/提交、第二个 agent 自动执行、工作区读写与越权/越界拒绝、通用事件白名单、取消运行与单活跃释放、登录限流、运行完成与事件完整性、用量与 transcript 查询接口。冒烟使用 `AGENT_RUNTIME=fake`（必须非生产），**不依赖真实模型凭据或 harness 镜像**。

重启恢复验证：临时在环境里设 `FAKE_HARNESS_DELAY_MS=10000` 重建 api，然后

```bash
ADMIN_PASSWORD=... \
RESTART_CMD="wsl -d Ubuntu-26.04 -- docker restart infra-api-1" \
npm run recovery
```

它会在智能体节点运行中重启 API，检查 `node.fail → node.retry → node.start` 与运行继续完成。验证后移除该环境变量并重建 api。

## M1 验收

[出口检查表](docs/product/m1-acceptance.md) 把 #9 的五条验收标准映射到可执行证据。真实 pi 验收（没有凭据时无法在自动化里替代）：

```bash
npm run build:harness
ADMIN_PASSWORD=... E2E_CREDENTIAL=<项目模型凭据> E2E_MODEL=deepseek/deepseek-flash \
PEER_USER=<第二成员> PEER_PASSWORD=<第二成员密码> \
API_BASE=http://127.0.0.1:8080/api npm run e2e:real
```

`scripts/e2e-real.mjs` 先做前置检查：无凭据的真实智能体节点必须是可读的预检失败（fake 模式下会拒绝运行，避免把假产出当验收）。通过后覆盖：真实 agent → 人工（打开 code-server 并在容器内写入计划）→ 真实 agent、缺必需输出、取消、共享目录冲突（第二成员修改 → 提交 409 → 确认后完成）。`E2E_CREDENTIAL` 不会打印。共享冲突必须由 `PEER_USER`/`PEER_PASSWORD` 的第二个成员产生；未设置时该项计 FAIL。code-server 写入失败同样计 FAIL，文件 API 只用于让后续检查继续。

2026-12-11 已在真实 pi + DeepSeek 环境跑通：`M1 E2E OK`。同一轮还修掉了 Docker Desktop 上 `/containers/{id}/wait` 长连接被提前断开的问题，改为短轮询容器状态。

第二个成员在 M3 账号管理之前用辅助脚本预置（密码走环境变量）：

```bash
DATABASE_URL=postgres://cowoker:<POSTGRES_PASSWORD>@127.0.0.1:5433/cowoker \
MEMBER_PASSWORD=<至少 8 位> npm run member:create -- e2e-peer
```

## M2 验收

[M2 出口检查表](docs/product/m2-acceptance.md) 把 v1 验收脚本 §11 第 4–8 步与“外部作业跨重启收敛”映射到可执行证据；第 1–3 步所需的角色卡/插件/成员授予由脚本预置（系统区 UI 在 M3）。脚本自带 API 与示例 HTTP runner，只需要一个可连接的 Postgres：

```bash
DATABASE_URL=postgres://cowoker:<密码>@127.0.0.1:5433/cowoker \
ADMIN_PASSWORD=... npm run e2e:m2
# 调试：保留临时 DATA_DIR/PLUGINS_DIR
DATABASE_URL=... ADMIN_PASSWORD=... npm run e2e:m2 -- --keep
```

它预置四张种子角色卡、一个工具插件、两个成员与角色授予，跑通准备（agent）→ 仿真（人工）→ 汇总（agent）→ 评审（人工），另并行核对工况与异步工具节点；在工具节点 `waiting_external` 时重启 API 并验证外部作业收敛，随后评审退回仿真，核对轮次 2、只重置目标及下游、轮次历史、退回包与 `.rounds/1` 快照。2026-12-11 在 Windows + `postgres:17-alpine` 上实际通过：`M2 E2E OK`（85 PASS / 0 FAIL）。fake harness 只写 `agent-output.md`，不使用 `case-matrix.yaml`；真实 pi 路径见 M1 验收。

## 目录

```
apps/api        NestJS 模块化单体：认证、项目、角色卡、运行引擎、工作区
apps/web        React + Vite + React Flow 前端
infra           Docker Compose、环境变量示例、nginx 反代、pi harness 镜像
docs            规格、实施计划、ADR
spikes          M0 技术验证（ACP、code-server、状态机、插件执行器）
scripts         端到端冒烟、真实模式验收与恢复脚本（lib/ 为共享客户端）
```

## 已完成 / 待续

已完成：

- 本地账号登录、服务端会话、登录限流与认证审计
- 项目 CRUD、成员邀请、流水线草稿与图校验、角色卡及版本
- 流水线版本快照（图未变时复用当前版本，变才建新版本）、单活跃运行、事件溯源 + Postgres 乐观并发
- 运行/节点状态机、依赖门控、分支跳过与汇聚、退回轮次
- AgentRuntime 端口：智能体节点只经端口执行；`AGENT_RUNTIME=fake` 供测试与本地演示，默认走容器运行时
- 标签化 ContainerRunner：按运行/节点标签启动、停止、列出容器，启动时清理孤儿容器并写审计
- 重启恢复先停止旧 harness 容器，再把中断的智能体节点 `fail → retry` 重排
- 取消：`run.cancel` 与 `POST /runs/:id/nodes/:nodeId/cancel`；运行时先 5 秒宽限（容器 SIGTERM → ACP `session/cancel`）再 kill，节点 `cancelled` 并写审计
- 并发：全局默认 4、单项目默认 2（`AGENT_CONCURRENCY_GLOBAL` / `AGENT_CONCURRENCY_PROJECT`），就绪节点按 FIFO 排队，超限保持 `ready`
- 工具节点：插件 operation 绑定与运行前校验（插件/版本、`inputSchema`）、同步完成或 `202 + jobId` 异步作业、退避轮询、超时/取消 `DELETE` 与审计、产物按 output 声明校验；外部作业全局默认 8（`TOOL_CONCURRENCY_GLOBAL`），超限保持 `ready`，API 重启后恢复轮询
- 预检/认证失败立即 `failed` 且可读，标记为可重试，不会自动进入等待裁决
- 项目级模型凭据：AES-256-GCM 加密、按项目 + provider、负责人/管理员维护、只写不读与审计；按角色卡模型解析、解密后写入每会话临时 `PI_CODING_AGENT_DIR`
- 真实 pi `1.9.0` ACP harness：session brief（节点/角色卡/运行轮次/上游产物/输出声明/沙箱策略）、包装器与空挂载遮蔽项目 `.pi` 与上下文文件、可读的缺凭据/预检/harness 错误
- 会话 transcript 按会话落盘并聚合工具更新；审计只写一条会话摘要；用量按运行/节点查询（token，可用时含 USD 成本）
- 人工节点派工校验与承担者提交、节点工作区文件 API、智能体目录只读
- 每节点 code-server 4.149.1：承担者打开即启动、`/workspace/{projectId}/{nodeId}/` 同源 nginx 反代（`auth_request` + WebSocket）、节点目录 rw/祖先 ro、闲置 10 分钟回收、全局上限 8、提交即停；负责人/管理员只读文件 API
- 项目共享目录：创建即建目录、工作区 rw/智能体 ro 挂载、成员平台文本 API 与写审计、打开工作区记基线、提交前列出变化文件并确认（审计），扫描忽略 `.cowoker/`
- 输出声明：角色卡版本声明必需/可选交付物，节点可实例覆盖（节点字段 `outputs`，也可用 `artifactSpecs`）；人工提交与智能体结束按必需 glob 检查，缺失不能完成；没有必需输出时必须填写文字结论；glob 相对节点目录，`*` 不跨目录、`**` 跨目录、区分大小写、不跟随符号链接；角色卡界面可新增版本并编辑输出声明
- 运行/系统事件审计、容器化部署与健康检查
- M1 验收：真实 pi 模式 agent → 人工（code-server）→ agent 脚本、fake 冒烟扩展取消路径、重启恢复脚本、[出口检查表](docs/product/m1-acceptance.md)；2026-12-11 真实 DeepSeek 环境 `M1 E2E OK`

待续（按实施计划）：

- 系统区：角色卡版本管理 UI、工具插件/ harness/模型密钥管理、完整节点级权限矩阵（M3）
- 看板、项目/节点记忆、站内通知（M4）
- 镜像基于锁文件的可复现构建与容量/离线交付（M5）
