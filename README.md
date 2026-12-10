# Cowoker

面向工控研发团队的本地部署协作平台。项目是一条版本化流水线，节点是工作项；人工节点与智能体节点通过节点私有目录中的交付物交接。

当前仓库处于 **M1（骨架与最小闭环）**：登录/会话、项目与成员、流水线画布、角色卡版本、带事件溯源的运行状态机、智能体运行时端口（假 harness 可显式启用）与标签化容器运行时、项目级模型凭据、节点工作区文件、审计与 Docker Compose 已打通。真实 ACP harness、code-server 工作区与完整权限矩阵仍在后续迭代（见文末）。

- 设计文档：[v1 规格](docs/product/v1-spec.md) · [实施计划](docs/product/v1-implementation-plan.md) · [术语表](GLOSSARY.md)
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

- `.env.example` 中的 `AGENT_RUNTIME=fake` 是 M1 演示设置，智能体节点执行假 harness；真实 harness 需设为 `container`，并提供 `HARNESS_IMAGE` 与宿主机数据路径 `DATA_HOST_DIR`。
- API 通过 `/var/run/docker.sock` 按标签管理 harness 容器；API 启动时会清理没有活跃运行引用的孤儿容器。
- `postgres` 与 `api` 只绑定 `127.0.0.1`，对外入口只有 web 的 `8080`。
- 管理员密码由 `ADMIN_PASSWORD` 管理：API 每次启动会把 `admin` 的密码同步为该值。
- 部署在 HTTPS 反向代理之后时，将 `COOKIE_SECURE=true`。
- 数据卷：`cowoker-pg`（数据库）与 `cowoker-data`（节点工作目录）。

`infra/.env` 已被 git 忽略，**不要提交**。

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

## 验证

```bash
npm run build          # API tsc + Web Vite
npm test               # 运行状态机单测
ADMIN_PASSWORD=<与 API 一致> npm run smoke
# 打容器入口：API_BASE=http://127.0.0.1:8080/api ADMIN_PASSWORD=... npm run smoke
```

冒烟覆盖 **agent → 人工 → agent** 完整闭环：未登录拒绝、登录/会话、项目与流水线、环校验、单活跃运行、模型凭据只写不读与 provider 校验、根 agent 自动执行、人工开始/提交、第二个 agent 自动执行、工作区读写与越权/越界拒绝、通用事件白名单、登录限流、运行完成与事件完整性。

重启恢复另有一项验证：临时在环境里设 `FAKE_HARNESS_DELAY_MS=10000` 重建 api，然后

```bash
ADMIN_PASSWORD=... \
RESTART_CMD="wsl -d Ubuntu-26.04 -- docker restart infra-api-1" \
node scripts/recovery-test.mjs
```

它会在智能体节点运行中重启 API，检查 `node.fail → node.retry → node.start` 与运行继续完成。验证后移除该环境变量并重建 api。

## 目录

```
apps/api        NestJS 模块化单体：认证、项目、角色卡、运行引擎、工作区
apps/web        React + Vite + React Flow 前端
infra           Docker Compose、环境变量示例、nginx 反代
docs            规格、实施计划、ADR
spikes          M0 技术验证（ACP、code-server、状态机、插件执行器）
scripts         端到端冒烟脚本
```

## M1 已完成 / 待续

已完成：

- 本地账号登录、服务端会话、登录限流与认证审计
- 项目 CRUD、成员邀请、流水线草稿与图校验、角色卡及版本
- 流水线版本快照、单活跃运行、事件溯源 + Postgres 乐观并发
- 运行/节点状态机、依赖门控、分支跳过与汇聚、退回轮次
- AgentRuntime 端口：智能体节点只经端口执行；`AGENT_RUNTIME=fake` 供测试与本地演示，默认走容器运行时
- 标签化 ContainerRunner：按运行/节点标签启动、停止、列出容器，启动时清理孤儿容器并写审计
- 重启恢复先停止旧 harness 容器，再把中断的智能体节点 `fail → retry` 重排
- 项目级模型凭据：AES-256-GCM 加密、按项目 + provider、负责人/管理员维护、只写不读与审计（harness 注入随 #3）
- 人工节点派工校验与承担者提交、节点工作区文件 API、智能体目录只读
- 运行/系统事件审计、容器化部署与健康检查

待续（按实施计划）：

- 真实 pi（`1.9.0`）ACP harness、预认证配置隔离、session brief/transcript
- 每节点 code-server 与同源反代、共享目录冲突检测
- 角色授予、代理角色、完整节点级权限矩阵（M3）
- 人工/智能体节点的输出 glob 检查（artifactSpecs）
- 暂停/恢复/取消/退回裁决的 UI、看板、记忆、工具插件
- 镜像基于锁文件的可复现构建（M5）
