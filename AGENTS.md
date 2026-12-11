# Repository Guidelines

## Map

- `apps/api` — NestJS API 与运行协调器；运行/节点状态机在 `src/engine.ts`，智能体执行在 `src/agent-runtime.ts`，工具节点作业与外部作业轮询在 `src/tool-jobs.ts`，工具节点配置与轮询退避在 `src/tool-nodes.ts`，外部作业并发在 `src/tool-concurrency.ts`，判断节点的公式配置与求值、agent 评估配置与结果校验在 `src/branch.ts`、受限公式语法在 `src/formula.ts`，插件 manifest 与输入 schema 校验在 `src/plugins.ts`，节点 code-server 生命周期在 `src/workspace-runtime.ts`，项目共享目录与冲突基线在 `src/shared.ts`，输出声明与 glob 检查在 `src/artifacts.ts`。
- `apps/web` — React + Vite 前端（流水线画布、节点面板）。
- `infra/harness` — 容器内的 pi ACP 会话运行器，经 `/control` 交换结果（[ADR-0013](docs/adr/0013-in-container-pi-session-over-control-mounts.md)）。
- `scripts/` — smoke 与开发辅助脚本。
- 根 `index.html` 是早期 UX 原型，只读参考，不再演进；前端以 `apps/web` 为准。

运行、部署、真实 harness 与凭据配置见 [README.md](README.md)。里程碑与剩余工作见 [v1 实施计划](docs/product/v1-implementation-plan.md)；领域词汇见 [GLOSSARY.md](GLOSSARY.md)；已定决策见 [ADR](docs/adr/)，改动涉及的领域行为先读对应 ADR。

## Checks

`npm run check` = 类型检查（api + web）+ 全部测试（api vitest + harness 契约测试）。提交前由 `.githooks/pre-commit` 执行；新克隆后运行一次 `git config core.hooksPath .githooks`。

端到端冒烟：`npm run smoke`，默认打 `http://127.0.0.1:3001/api`，可用 `API_BASE` 覆盖。

M2 验收：`npm run e2e:m2`（需要 `DATABASE_URL` 与 `ADMIN_PASSWORD`；脚本自带临时 API 与示例 runner，覆盖 §11 第 4–8 步与外部作业跨重启收敛，第 1–3 步所需的角色卡/插件/成员授予由脚本预置）。证据与已知限制见 [M2 出口检查表](docs/product/m2-acceptance.md)。

## Gotchas

- **同一时间只允许一个 dev API 进程**。`npm run dev:api` 在 `PORT`（默认 3001）被占用时会报出占用进程并退出；清理后重启用 `npm run dev:api -- --force`。旧进程会静默地继续服务旧代码，症状看起来像代码缺陷（例如新加的路由 404）。
- **Windows + Git Bash**：传给 `docker` 的容器内绝对路径（`-e X=/control`、`-v`）会被 MSYS 改写成 Windows 路径，需要在命令前加 `MSYS_NO_PATHCONV=1`。

## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues (`cyren2019/Cowoker`), managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical roles, default label names (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` plus `docs/adr/` at the repo root. See `docs/agents/domain.md`.
