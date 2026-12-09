# Spike 03 — 运行状态机

本 spike 分两部分：

1. **纯 reducer**（`src/engine.mjs`）：13/13 PASS，见 `RESULT.md`。
2. **Postgres 事务/并发/恢复**（`src/pg-spike.mjs`）：验证乐观并发、单活跃运行、崩溃回滚、事件重放。

## 要回答的问题

1. 依赖门控、并行分支、判断跳过与汇聚规则是否自洽？
2. 退回是否只重置目标及其下游，独立分支保持完成？
3. 退回预算、等待裁决、加轮是否可表达？
4. 失败、重试、暂停、取消、单活跃运行、单节点单飞是否可表达？
5. 事件幂等与重放能否支撑“崩溃后从事件日志恢复”？

## 运行

纯逻辑：

```bash
npm start
```

Postgres 部分（在 WSL 里起库）：

```bash
docker compose up -d --wait
npm run pg
```

默认连接 `postgres://postgres:spike@127.0.0.1:15432/cowoker`，可用 `DATABASE_URL` 覆盖。若 Windows 到 WSL 的 localhost 端口不通，在 WSL 内运行脚本（需要 Node），或把 `DATABASE_URL` 指到 WSL IP。`docker-compose.yml` 用 tmpfs，数据是临时的，脚本每次重建表。

## 覆盖

- 线性门控与运行完成
- 并行分支与汇聚
- 判断节点选择、非选中分支跳过、汇聚仍成立
- 退回：目标/下游重置、独立分支保持、轮次递增
- 退回目标必须是祖先
- 3 轮预算、第 4 次进入等待裁决、加轮后继续
- 失败→等待裁决→重试
- 暂停只停调度、运行中节点可完成
- 取消
- 单活跃运行/项目、单节点单飞
- 事件幂等、事件重放等价
- Postgres：单活跃运行 partial unique index；两事件并发 + 版本冲突重试；重复事件唯一约束；kill backend 后事务回滚；事件日志重放

## 未覆盖

- 接管（agent 节点临时转人工）
- 退回包/产物快照（属于工作区与存储层）
- 多运行并发调度
