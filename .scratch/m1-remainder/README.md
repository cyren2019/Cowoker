# M1 剩余票（本地 tracker）

来源：ADR-0005–0011、[spike 05](../../../spikes/05-pi/RESULT.md)、[M1 对抗审查的推迟项](../../../docs/reviews/2026-12-10-m1-adversarial-review.md)。

状态：已发布到 GitHub Issues（#1–#9），标签 `ready-for-agent`，阻塞关系为原生 issue dependencies。本地文件保留为工作副本。

## 票

| # | GitHub | 票 | 阻塞于 |
|---|---|---|---|
| 01 | [#1](https://github.com/cyren2019/Cowoker/issues/1) | 容器运行时与 AgentRuntime 端口（前置重构） | — |
| 02 | [#2](https://github.com/cyren2019/Cowoker/issues/2) | 项目凭据（按项目 + provider） | — |
| 03 | [#3](https://github.com/cyren2019/Cowoker/issues/3) | 真实 pi harness 最小闭环 | #1, #2 |
| 04 | [#4](https://github.com/cyren2019/Cowoker/issues/4) | harness 生命周期：取消、重跑、并发、预检 | #3 |
| 05 | [#5](https://github.com/cyren2019/Cowoker/issues/5) | code-server 工作区（人工节点） | #1 |
| 06 | [#6](https://github.com/cyren2019/Cowoker/issues/6) | 项目共享目录与冲突基线 | #5 |
| 07 | [#7](https://github.com/cyren2019/Cowoker/issues/7) | 输出声明（artifactSpecs） | #3, #5 |
| 08 | [#8](https://github.com/cyren2019/Cowoker/issues/8) | 流水线版本复用 | — |
| 09 | [#9](https://github.com/cyren2019/Cowoker/issues/9) | M1 收口：智能体 → 人工 → 智能体 | #3, #4, #5, #6, #7 |

## 依赖图

```
01 ──▶ 03 ──▶ 04 ──┐
 │      │           │
 │      └──▶ 07 ◀───┼── 05 ──▶ 06
 │                  │           │
02 ──▶ 03           │           │
                    └──▶ 09 ◀───┘
08（独立）
```

## 前沿

01、02、08 可以立即开始。01 与 02 完成后，03 解锁；05 只需 01。
