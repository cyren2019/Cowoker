# M1 的 harness 改为 pi

> 状态：accepted；spike 05 已验证 initialize/session/prompt/工具/cancel/usage（DeepSeek Flash），容器挂载待实现阶段验证。

M1 不再以 Claude Code 作为第一个真实 harness，改用 pi（MIT，provider 无关）。ACP 仍是唯一外部线协议，pi 通过第三方 ACP 适配器接入：默认 `pi-acp`（svkozak，MIT，Node 22+，要求 pi `0.99.0+`，启动 PATH 上的 `pi --mode rpc`；已用 pi `1.9.0` 验证 initialize/session/configOptions），失败再试 `@automatalabs/pi-acp`（Apache-2.0，功能更全但固定 pi `0.87.1`）。`@victor-software-house/pi-acp` 要求 Bun，不作为默认。容器隔离、配置隔离与重跑语义沿用 ADR-0005/0008；pi 没有权限系统，M1 接受容器挂载与网络为唯一边界；适配器不发权限请求。

## 考虑过的选项

- Claude Code 先跑：第一方 ACP 适配器、spike 已完成，M1 风险最低；但 CLI 专有、只能走 Anthropic，长期受制于供应商。
- pi 原生 RPC：官方且稳定，但引入第二种线协议，违背 ADR-0004 的单一 ACP 端口。
- pi 经 ACP 适配器：保留 ADR-0004，代价是多一个第三方依赖；选此。

## 后果

- harness 种子与角色卡的模型 id 改为 pi 的 `provider/model` 格式；配置目录用 `PI_CODING_AGENT_DIR`。
- 必须关闭或拒绝扩展、技能、上下文文件与项目 `.pi/`；节点私有目录可写，这是注入面。默认适配器允许通过 `PI_ACP_PI_COMMAND` 包一层 `pi` 加关闭参数，容器空挂载作为第二道防线（ADR-0010）。
- 没有逐工具权限请求；容器挂载与网络是边界，工具调用只记录。
- pi 与适配器版本必须固定：默认 `pi-acp@0.0.36` + pi `1.9.0`；备选 automatalabs `0.9.4` 固定 pi `0.87.1`。保留一组 ACP 契约测试，适配器是 `0.0.x`，升级要显式验证。
- ADR-0004 的“Claude 第一、Codex 第二”顺序被取代；ACP 作为唯一线协议的结论不变。
- 若 spike 失败，M1 回退 Claude，pi 记入 M2。
