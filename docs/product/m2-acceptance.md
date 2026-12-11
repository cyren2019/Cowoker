# M2 出口检查表

M2 的出口标准：v1 验收脚本 §11 的第 1–8 步通过；外部作业在编排器重启后仍能收敛（[实施计划](v1-implementation-plan.md) §3）。本表把 [issue #22](https://github.com/cyren2019/Cowoker/issues/22) 的检查项映射到可执行证据。自动化的 `npm run e2e:m2` 实际覆盖第 4–8 步与外部作业收敛；第 1–3 步所需的角色卡/插件/成员授予由脚本预置（系统区 UI 在 M3，差异见下一节）。第 9–10 步（看板/审计/节点删除）不属于 M2：看板在 M4，节点删除与项目生命周期已由 #19 的测试覆盖。

当前状态（2026-12-11）：fake harness 环境 `npm run e2e:m2` 实际运行通过（`M2 E2E OK`，88 PASS / 0 FAIL）；`npm run check` 通过（API 502 个测试 + harness 契约测试）；`npm --workspace @cowoker/web run build` 与 `npm run runner:test` 通过。

## 环境

| 项 | 值 |
|---|---|
| 操作系统 | Windows 11 Pro 10.0.22621 |
| Node / npm | v24.13.0 / 11.19.0 |
| Docker | 27.4.0 |
| 数据库 | 临时 `postgres:17-alpine` 容器（`127.0.0.1` 随机端口，用完删除） |
| API | `NODE_ENV=development`、`AGENT_RUNTIME=fake`、临时 `DATA_DIR` 与 `PLUGINS_DIR`、端口 3102 |
| 外部 runner | `examples/http-runner/server.mjs`，端口 19090，随机 token |
| 智能体执行 | fake harness（不调用真实模型；真实 pi 验收见 [M1 检查表](m1-acceptance.md)） |
| Shell | Git Bash（Windows） |

## 脚本预置范围（与 §11 第 1–3 步的差异）

系统区 UI 在 M3，因此本次验收按 M1 `member:create` 的同一策略预置：

- **四张角色卡**：直接使用数据库种子 `role-dev` / `role-test` / `role-pm` / `role-sim` 及其 `role-*-v1` 版本；脚本断言四张都存在，并绑定到流水线节点。
- **一个工具插件**：把 `examples/http-runner/plugins/manifest.yaml` 复制到临时 `PLUGINS_DIR`，并把 endpoint 端口替换为本次 runner 端口。
- **两个成员账号**：`e2e-m2-sim`、`e2e-m2-review` 直接用 API 的 scrypt 格式写入 `accounts`；项目成员关系走 `POST /projects/:id/members`；`role_grants` 用 SQL 写入（仿真成员 `role-sim`，评审成员 `role-pm`、`role-test`）。脚本不打印任何密码。
- **项目凭据**：`PUT /projects/:id/credentials/http_runner` 写入 runner token（只写不读，响应不含明文）。

未覆盖的 §11 第 1–3 步内容：Claude Code / Codex harness 注册、模型密钥录入、bash/python/OpenFAST 三个插件、全局工作区预设。这些属于 M3 系统区。

## 检查表

- [x] **脚本预置四张角色卡、一个工具插件与成员授予**
  - 证据：`PASS 使用种子角色卡 role-dev/role-test/role-pm/role-sim`、`PASS 两个成员账号已写入数据库`、`PASS 仿真成员持有 role-sim 授予`、`PASS 评审成员持有 role-pm/role-test 授予`、`PASS 预置项目凭据 http_runner（200）`、`PASS 凭据响应不含明文 token`。
- [x] **流水线：准备（agent）→ 仿真（人工）→ 汇总（agent）→ 评审（人工），另并行核对工况；评审退回仿真**
  - 节点：`prepare`（agent，`agent-output.md`）、`simulate`（人工，`simulation/*.md`）、`check`（人工，`check/*.md`，与仿真并行）、`report`（工具，`example.http-runner/report`，异步 20000ms，`results/report.json`）、`summary`（agent，`agent-output.md`）、`review`（人工，`review/*.md`）。
  - 证据：`PASS 准备输入 agent 完成（done）`、`PASS 仿真人工节点就绪`、`PASS 核对工况人工节点并行就绪`、`PASS 核对节点同时开始处理（201）`、`PASS 仿真节点第 1 轮完成`、`PASS 汇总 agent 完成（done）`、`PASS 评审节点就绪`。
  - fake harness 只写 `agent-output.md`；本脚本因此把 agent 输出声明设为该文件，**没有**伪造 `case-matrix.yaml`。
- [x] **第 7 步：退回后轮次 2，只重置仿真及下游，轮次历史与退回包可查**
  - 退回请求：`POST /runs/:id/nodes/review/submit`，`{ return: { to: "simulate", reason: "载荷结果与工况不一致，请复核第 2 轮" } }`。
  - 证据：`PASS 运行轮次变为 2（2）`、`PASS 仿真节点被重置并就绪`、`PASS 汇总节点被重置为 blocked`、`PASS 评审节点被重置为 blocked`、`PASS 独立分支核对节点保持 done`、`PASS 仿真节点进入第 2 轮`、`PASS 核对节点仍在第 1 轮`。
  - 历史与包：`GET /runs/:id/rounds`、`GET /runs/:id/nodes/simulate/rounds`、`GET /runs/:id/nodes/simulate/return-package` 均通过；详见下方“退回包与轮次历史”。
  - 文件：仿真节点 `.rounds/1/simulation/result.md` 存在，内容与第 1 轮一致；工作区根的声明产物已删除（`PASS 工作区根的声明产物已清理`）。
- [x] **第 8 步：仿真第 2 轮完成，评审通过，运行完成**
  - 证据：`PASS 仿真节点第 2 轮完成`、`PASS 第 2 轮汇总 agent 完成`、`PASS 第 2 轮评审完成`、`PASS 运行完成（completed）`、`PASS 完成的运行处于第 2 轮`；六个节点全部 `done`。
- [x] **外部作业：接受后重启 API，恢复轮询并收敛到 `done`**
  - 观测：工具节点 `ready → running → waiting_external`（runner 返回 `202 + jobId`）；此时 `taskkill /T /F` 结束 API 进程树，健康检查不可达；随后用同一 `DATABASE_URL` / `DATA_DIR` / `PLUGINS_DIR` / 端口重启 API，健康恢复后平台继续 `GET /jobs/{jobId}` 轮询，节点 `done`。
  - 证据：`PASS 工具节点进入 waiting_external`、`PASS API 已停止（健康检查不可达）`、`PASS API 重启后健康（ok）`、`PASS 重启后外部作业收敛为 done（done）`、`PASS 产物 results/report.json 已落盘`、`PASS 产物 SHA-256 与 runner 一致`、`PASS 节点结果与产物中的 jobId 一致`。
- [x] **证据写入检查表；`npm run check` 与 fake 冒烟通过**
  - `npm run e2e:m2`：`M2 E2E OK`（88 PASS / 0 FAIL）。
  - `npm run smoke`（同一临时 API）：`SMOKE OK`（52 PASS / 0 FAIL）。
  - `npm run check`：类型检查（api + web）+ API 485 tests + harness 契约测试，全部通过。

## 执行命令

```bash
# 1) 临时 Postgres（示例；可用任意空闲端口）
docker run -d --name cowoker-e2e-m2-pg \
  -e POSTGRES_USER=cowoker -e POSTGRES_PASSWORD=<临时密码> -e POSTGRES_DB=cowoker \
  -p 127.0.0.1::5432 postgres:17-alpine
docker port cowoker-e2e-m2-pg 5432/tcp     # 例如 127.0.0.1:2502

# 2) M2 验收（脚本自带 API 与 runner；端口被占用时自动改用空闲端口）
DATABASE_URL=postgres://cowoker:<临时密码>@127.0.0.1:2502/cowoker \
ADMIN_PASSWORD=<临时管理员密码> \
npm run e2e:m2

# 调试时保留临时 DATA_DIR/PLUGINS_DIR
DATABASE_URL=... ADMIN_PASSWORD=... npm run e2e:m2 -- --keep
# 等价：E2E_M2_KEEP=1

# 3) 冒烟（对同一临时数据库启动的 API）
DATABASE_URL=... ADMIN_PASSWORD=... NODE_ENV=development AGENT_RUNTIME=fake \
DATA_DIR=<临时目录>/data PLUGINS_DIR=<临时目录>/plugins PORT=3103 \
npm --workspace @cowoker/api run dev
API_BASE=http://127.0.0.1:3103/api ADMIN_PASSWORD=... npm run smoke

# 4) 静态检查与单测
npm run check

# 5) 清理
docker rm -f cowoker-e2e-m2-pg
```

可用环境变量：`E2E_M2_PORT`（API，默认 3102）、`E2E_M2_RUNNER_PORT`（runner，默认 19090）、`COWOKER_SECRET_KEY`（缺失时生成临时值）、`E2E_M2_KEEP=1` / `--keep`。脚本不打印密码、token 或主密钥，并在 `finally` 中结束 API/runner 进程树、删除临时目录（`--keep` 时保留）。

## 实际观测证据（2026-12-11）

最终一次 `npm run e2e:m2` 的关键输出：

```
[e2e] 项目 a9ccd93a-c411-43b4-8106-6e2bbd4b5934 / 运行 8dde51de-2306-4142-8ac4-4d5a4485a9f9
[e2e] 外部作业 jobId：job-980fce6e-e7a9-49d7-a208-e09825c4798f
PASS 准备节点生成 §11 第 4 步的 case-matrix.yaml（fake 占位）
PASS 工具节点进入 waiting_external（waiting_external）
PASS API 已停止（健康检查不可达）
PASS API 重启后健康（ok）
PASS 重启后外部作业收敛为 done（done）
[e2e] 外部作业产物：.../nodes/report/results/report.json
      sha256=fca03dd494cdce215b56acaf2bd5dc1bf1742bf614b7d45ea8c525fb7dcb969c
PASS 运行轮次变为 2（2）
PASS 独立分支核对节点保持 done
PASS 快照标记归属本运行，后续运行同轮次不会覆盖
PASS 轮次历史产物 SHA-256 与第 1 轮内容一致（d5aab6adab122107ad548cbfd74b5dd0634fc648748ac815efe0569e5b6abbe0）
PASS 退回包注入目标节点第 1 轮产物
PASS 运行完成（completed）
M2 E2E OK
```

runner 日志（节选）：

```
POST /operations/report 202 job=job-980fce6e-e7a9-49d7-a208-e09825c4798f
GET /jobs/job-980fce6e-... 200 running        # 重启前
GET /jobs/job-980fce6e-... 200 running        # 重启后恢复轮询
job job-980fce6e-... completed
GET /jobs/job-980fce6e-... 200 completed
GET /artifacts/job-4bbc266d-.../report.json 200 sha256=d4e4532b...
```

### 节点状态

| 节点 | 第 1 轮 | 退回后（轮次 2） | 第 2 轮结束 |
|---|---|---|---|
| `prepare` | `done` | `done`（未重置） | `done` |
| `simulate` | `done` | `ready`，`round=2` | `done`，`round=2` |
| `check` | `done` | `done`，`round=1`（独立分支） | `done` |
| `report` | `waiting_external` → 重启后 `done` | `done` | `done` |
| `summary` | `done` | `blocked` | `done`，`round=2` |
| `review` | `done`（退回） | `blocked` | `done`，`round=2` |

运行状态：`running`（含外部作业等待）→ 退回后仍 `running` → 全部节点 `done` 后 `completed`，`round=2`。

### 退回包与轮次历史

`GET /runs/:id/rounds` 返回轮次 2 的条目（字段已由断言核对，节选）：

```json
{
  "round": 2,
  "finishedRound": 1,
  "from": "review",
  "to": "simulate",
  "reason": "载荷结果与工况不一致，请复核第 2 轮",
  "nodes": {
    "simulate": {
      "artifacts": [
        {
          "path": "simulation/result.md",
          "size": 79,
          "sha256": "d5aab6adab122107ad548cbfd74b5dd0634fc648748ac815efe0569e5b6abbe0"
        }
      ]
    }
  }
}
```

- `GET /runs/:id/nodes/simulate/rounds`：条目 `round=2`、`finishedRound=1`、`isTarget=true`，含同一产物清单。
- `GET /runs/:id/nodes/simulate/return-package`：`round=2`、`finishedRound=1`、`from=review`、`to=simulate`，`artifacts` 与 `targetArtifacts` 均含 `simulation/result.md` 与上述 SHA-256。
- 文件系统：`<DATA_DIR>/projects/0c53a7d3-.../nodes/simulate/.rounds/1/simulation/result.md` 存在且哈希一致；工作区根的 `simulation/result.md` 已按声明清理。快照目录含 `.snapshot-run` 标记，记录归属本次运行。
- 快照按运行隔离：`.rounds/{round}` 留给该轮次的第一个快照；若同轮次已有其他运行的快照，本运行归档到 `.rounds/{round}/{runId}`，绝不覆盖旧快照（回归测试覆盖两次运行同轮次）。

### 产物 SHA-256

| 产物 | SHA-256 | 说明 |
|---|---|---|
| `nodes/simulate/.rounds/1/simulation/result.md` | `d5aab6adab122107ad548cbfd74b5dd0634fc648748ac815efe0569e5b6abbe0` | 由第 1 轮写入内容独立计算，轮次历史/退回包/快照三处一致 |
| `nodes/report/results/report.json` | `fca03dd494cdce215b56acaf2bd5dc1bf1742bf614b7d45ea8c525fb7dcb969c` | 平台落盘文件、runner 日志与节点结果一致；内容含同一 `jobId` |

`report.json` 的 SHA-256 依赖 runner 生成的随机 `jobId`，每次运行不同；脚本以 runner 下载日志中的 `sha256=` 作为独立期望值，再与落盘文件比对。

## 已知限制

- **fake harness 映射**：智能体节点写 `agent-output.md`；对声明中没有通配符的字面路径（如 §11 第 4 步的 `case-matrix.yaml`），fake 运行器再写一个确定性占位文件 `# fake artifact: <glob>`，因此本验收可以断言该文件存在。占位内容不代表真实 harness 产出；真实 pi 的 agent → 人工 → agent 链路由 [M1 验收](m1-acceptance.md) 的 `npm run e2e:real` 覆盖。通配符产物仍需真实 harness。
- **系统区未覆盖**：角色卡/插件/成员的预置走脚本与种子，不是 §11 第 1–3 步的系统区 UI；harness 注册、模型密钥、三个实际工具插件、工作区预设在 M3。
- **只重启 API，不重启 runner**：示例 runner 的作业只在内存中，重启 runner 会丢失作业；生产 runner 需要持久化。平台侧已验证 `external_jobs` 表恢复轮询。
- **裁决/接管/运行控制 UI**：本脚本不触发 `awaiting_decision` 或接管；这些行为由 #17/#18 的单测与 UI 覆盖，不在本验收路径中。运行结束后的“永久改为人工节点”与运行中转派由单元测试和 UI 覆盖，同样不在本脚本路径中。
- **开发启动方式**：API 以 `ts-node` dev 启动，不是生产容器；容器化部署与端到端真实验收属于 M5。
- 本脚本需要可连接的 Postgres；它不会自动启动数据库。CI/本地按上方命令先起临时 Postgres，跑完删除。