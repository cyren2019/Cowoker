# 04: 判断节点（agent 评估）

**What to build:** 判断节点可改为 agent 评估：把节点配置、上游产物清单与 schema 放进 session brief，由智能体返回结构化判断（`pass`、理由、分支），平台校验 schema 后发出 `selected`；超时或不合 schema = 节点 `failed`。

**Blocked by:** 03 判断节点（受限公式）。

**Status:** ready-for-agent

- [ ] 节点配置：`mode: agent`、prompt、结果 JSON schema、超时。
- [ ] 复用 AgentRuntime 的项目凭据、容器隔离与 transcript/usage 记录。
- [ ] 返回结果校验 schema；不合法或超时 = `failed`，不默认选分支。
- [ ] 判断交付物与审计包含 pass/理由/分支。
- [ ] 测试用 fake harness 覆盖通过、不通过、schema 错误与超时。
