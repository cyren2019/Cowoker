# M2 票（本地 tracker）

来源：[实施计划 M2](../../../docs/product/v1-implementation-plan.md#m2-闭环与工具3-4-周)、[v1-spec](../../../docs/product/v1-spec.md) §4.2–4.6、§5.1–5.8、§9.2、§10.2、§11、[spike 04](../../../spikes/04-plugin/RESULT.md)。

状态：已发布到 GitHub Issues（#12–#22），标签 `ready-for-agent`，阻塞关系为原生 issue dependencies。

## 票

| # | GitHub | 票 | 阻塞于 |
|---|---|---|---|
| 01 | [#12](https://github.com/cyren2019/Cowoker/issues/12) | 工具插件 manifest 与 Executor 端口 | — |
| 02 | [#13](https://github.com/cyren2019/Cowoker/issues/13) | 工具节点接入运行引擎 | 01 |
| 03 | [#14](https://github.com/cyren2019/Cowoker/issues/14) | 判断节点（受限公式） | — |
| 04 | [#15](https://github.com/cyren2019/Cowoker/issues/15) | 判断节点（agent 评估） | 03 |
| 05 | [#16](https://github.com/cyren2019/Cowoker/issues/16) | 轮次、退回与退回包 | — |
| 06 | [#17](https://github.com/cyren2019/Cowoker/issues/17) | 等待裁决与接管 | 05 |
| 07 | [#18](https://github.com/cyren2019/Cowoker/issues/18) | 运行控制与裁决 UI | 06 |
| 08 | [#19](https://github.com/cyren2019/Cowoker/issues/19) | 节点删除、释放与归档 | — |
| 09 | [#20](https://github.com/cyren2019/Cowoker/issues/20) | 项目生命周期：复制、归档、删除 | — |
| 10 | [#21](https://github.com/cyren2019/Cowoker/issues/21) | Windows 外部 HTTP runner 示例 | 01, 02 |
| 11 | [#22](https://github.com/cyren2019/Cowoker/issues/22) | M2 收口：验收脚本与外部作业收敛 | 02, 05, 06, 07, 10 |

## 依赖图

```
01 ──▶ 02 ──▶ 11 ◀── 05 ──▶ 06 ──▶ 07
 │      │            │                  ▲
 └──▶ 10 ────────────┘                  │
                                        │
03 ──▶ 04                   08、09（M2 范围内，不阻塞出口）

11 ◀── 10
```

## 前沿

01、03、05、08、09 可以立即开始。

## 范围说明

- M2 出口按计划执行 v1 验收脚本 §11 第 4–8 步；第 1–3 步的角色卡/插件安装/角色授予在 M2 用脚本预置，系统区 UI 属 M3。
- 引擎已有分支跳过/汇聚、退回轮次与 pause/resume 事件（M1 提前落地）；M2 补的是运行时、文件快照、裁决动作与 UI，不重复实现状态机。
- 工具插件 manifest 支持 YAML 与 JSON；插件安装目录 `PLUGINS_DIR`，管理员 UI 在 M3。
