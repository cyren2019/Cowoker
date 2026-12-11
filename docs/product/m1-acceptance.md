# M1 出口检查表

M1 的出口标准：一条 **agent → 人工 → agent** 的流水线完整跑通；运行中重启编排器可恢复；工作区可打开、可提交（[实施计划](v1-implementation-plan.md)）。本表把 [issue #9](https://github.com/cyren2019/Cowoker/issues/9) 的五条验收标准映射到可执行的证据。

## 环境

| 模式 | 用途 | 配置 |
|---|---|---|
| fake harness | 自动化冒烟、恢复、输出/取消路径 | `NODE_ENV=development`、`AGENT_RUNTIME=fake` |
| 真实 pi | agent 真实执行、缺凭据/缺交付物、code-server | `NODE_ENV=production`、`AGENT_RUNTIME=container`、构建 `cowoker/harness-pi:1.9.0`、设置 `DATA_HOST_DIR`、项目凭据 |

真实模式下每个智能体节点一个 pi 容器；人工节点一个 code-server 容器。两者都需要 Docker。

当前状态（2026-12-11）：五项均已在真实 pi + DeepSeek 环境执行通过（`M1 E2E OK`，API 以 production + container 运行，项目凭据与第二成员 `e2e-peer`）。此前发现的 Docker Desktop 长连接 `/wait` 超时已改为短轮询容器状态（`container-runner.ts`）。

## 检查表

- [x] **真实 pi + DeepSeek 凭据跑通 agent → 人工 → agent；人工节点通过 code-server 完成**
  - 脚本：`npm run e2e:real`（`scripts/e2e-real.mjs`）。它创建角色卡、真实项目与凭据，跑完整三段流水线；人工节点先打开 code-server 工作区，再用 `docker exec` 在该容器的工作目录写 `notes/plan.md`（等价于在 IDE 中编辑），随后提交。
  - `docker exec` 失败时脚本会计 FAIL，并回退文件 API 只为让后续检查继续，不把回退当作验收。
  - 状态：2026-12-11 真实 DeepSeek 凭据下通过；两个智能体节点均为真实 pi 会话（transcript 与 usage 可查）。
- [x] **运行中重启 API，中断节点重跑，运行继续完成**
  - fake 模式（确定、可重复）：`FAKE_HARNESS_DELAY_MS=10000`，运行中执行 `RESTART_CMD`：
    `ADMIN_PASSWORD=... RESTART_CMD="..." npm run recovery`
  - 真实模式：同一脚本，设置 `RECOVERY_CREDENTIAL`/`RECOVERY_MODEL`（脚本建角色卡与输出声明），把 `RESTART_CMD` 指向 `docker restart <api-container>`；pi 会话需要足够长的窗口，脚本在节点 `running` 后立即重启。
  - 单测：`run-coordinator.test.ts`（启动恢复、旧容器清理）、`agent-runtime.test.ts`（重试语义）。
  - 状态：2026-12-10 在本机 fake harness 下实际重启 API，输出 `RECOVERY OK`（node.fail → node.retry → 完成）。
- [x] **共享目录冲突提示与输出声明检查在演示中可见**
  - 冲突：`e2e-real.mjs` 用第二个成员（`PEER_USER`/`PEER_PASSWORD`）在成员打开工作区后修改共享目录，提交返回 409 并列出文件；带 `confirmSharedChanges: true` 重试完成。未设置第二个成员时该检查计 FAIL（负责人本人写入不触发冲突）。Web 端弹出确认框（`submitWithSharedConfirmation`）。
  - 输出声明：`npm run smoke` 中人工节点缺 `notes/*.md` 时提交返回 400 与缺失声明；`e2e-real.mjs` 用不存在的必需 glob 验证智能体节点 `failed`。
  - 状态：2026-12-11 两项均通过（409 列出 `peer-note.md`；缺输出返回 `缺少必需输出：…`）。
- [x] **缺凭据、取消、缺输出都有可读提示并写审计**
  - 缺凭据：`agent-runtime.test.ts` 断言真实运行时在凭据缺失时返回可读、可重试错误并写 `agent.runtime.failed` 审计；`e2e-real.mjs` 在真实环境做同样检查。
  - 取消：`npm run smoke` 通过（`SMOKE OK`），取消运行后状态 `cancelled`、节点 `cancelled`、单活跃约束释放；`runs-cancel.test.ts` 断言 `run.node.cancel` 审计与运行时停止。
  - 缺输出：`agent-runtime.test.ts` 断言 `agent.artifacts.missing` 审计；人工提交缺输出/缺文字结论会写 `run.node.submitRejected` 审计（`runs-workspace.test.ts`）。
  - 审计没有查询 API（M3 权限矩阵时补），当前以单测断言写入为准。
- [x] **smoke/E2E 与 README/实施计划更新；M1 出口检查表通过**
  - `npm run check`（类型检查 + 全部单测 + harness 契约测试）
  - `npm run smoke`（fake harness）
  - `npm run e2e:real`（真实凭据环境，`M1 E2E OK`）
  - 文档：本表、README「M1 验收」、实施计划的 M1 出口。

## 执行命令

```bash
# 1. 静态与单测
npm run check

# 2. fake harness 冒烟（agent → 人工 → agent + 输出/取消/越权/限流）
ADMIN_PASSWORD=... npm run smoke

# 3. 真实 pi 验收
#    先构建 harness 镜像，并在 infra/.env 使用 production + container + DATA_HOST_DIR
npm run build:harness
ADMIN_PASSWORD=... \
E2E_CREDENTIAL=<项目模型凭据> \
E2E_MODEL=deepseek/deepseek-flash \
PEER_USER=<第二成员用户名> PEER_PASSWORD=<第二成员密码> \
API_BASE=http://127.0.0.1:8080/api \
npm run e2e:real

# 4. 重启恢复（智能体节点运行中重启 API）
ADMIN_PASSWORD=... \
RESTART_CMD="docker restart infra-api-1" \
API_BASE=http://127.0.0.1:8080/api \
npm run recovery
```

真实 E2E 的共享冲突需要第二个项目成员；账号管理 UI 在 M3，M1 用辅助脚本预置（直接写数据库，密码走环境变量，不进 shell 历史以外的参数）：

```bash
DATABASE_URL=postgres://cowoker:<POSTGRES_PASSWORD>@127.0.0.1:5433/cowoker \
MEMBER_PASSWORD=<至少 8 位> \
npm run member:create -- e2e-peer
```

然后把它作为 `PEER_USER`/`PEER_PASSWORD` 传给 `npm run e2e:real`；`e2e-real.mjs` 会自动把该账号加入演示项目。`E2E_CREDENTIAL` 只交给 API 的凭据接口，脚本不打印它。

## 已知限制

- 真实模式验收依赖外部模型服务与 Docker；本仓库的自动化测试与 smoke 使用 fake harness，不依赖网络。
- 共享冲突演示必须由**第二个成员**产生修改；负责人自己的平台写入会推进自己的基线，不触发冲突。
- 重启恢复的确定性演示使用 fake harness 的延迟；真实 pi 会话较短，`RESTART_CMD` 需在节点 `running` 的窗口内执行。
- 审计目前只落库、无查询接口；检查表以单测与事件流作为证据。
