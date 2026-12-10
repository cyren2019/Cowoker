# Spike 05 结果 — pi ACP 接入

日期：2026-12-10
状态：**PASS（有约束）**；容器挂载测试待验证
默认适配器：`pi-acp@0.0.36`（svkozak）+ pi `1.9.0`
备选：`@automatalabs/pi-acp@0.9.4` + pi `0.87.1`
客户端：`@agentclientprotocol/sdk@2.13.2`（ACP v1）

## 结论

svkozak 的 `pi-acp` 能在无头模式下驱动 pi `1.9.0`，ACP 协议 v1 兼容。用 DeepSeek Flash 跑通了 initialize、session/new、模型设置、prompt、工具调用、cancel 与 usage。pi 1.9.0 在非交互模式下项目 trust 默认 `ask`，项目扩展默认不执行；但 `AGENTS.md` 不受 trust 保护，因此仍需包装器关闭扩展/上下文文件，并在容器内用空挂载兜底。容器挂载与祖先/共享目录只读限制尚未验证，原因是本机 Docker 镜像仓库超时。

## 结果（默认适配器 C）

| # | 测试 | 结果 |
|---|---|---|
| 1 | initialize | **PASS**：`protocolVersion=1`；auth `pi_terminal_login`；capabilities 含 load/list/close/delete、prompt image |
| 2 | session/new 与 configOptions | **PASS**：model 与 thought_level；默认 `anthropic/claude-opus-5-5`、thinking `medium` |
| 3 | 基础 prompt | **PASS**：`deepseek/deepseek-flash`，`stopReason=end_turn`，文本 `COWOKER_PI_OK`，1.6 秒 |
| 4 | 工具调用 | **PASS**：write + bash 两次 tool call；`note.txt` 内容 `hello-cowoker`；3.1 秒 |
| 5 | cancel | **PASS**：首个 chunk 后取消，`stopReason=cancelled`，0.96 秒 |
| 6 | usage | **PASS**：`usage_update` 上报 tokens（basic 1540/128000，tool 1754/128000）；cost 未上报，因为模型 cost 元数据设为 0 |
| 7 | 模型 | **PASS**：列出并切到 `deepseek/deepseek-flash`；同一 provider 也列出 `deepseek/deepseek-v4-pro` |
| 8 | 配置隔离 | **PASS（包装器）**：pi 1.9.0 默认项目 trust `ask`，扩展不执行；包装器显式 `--no-approve --no-extensions --no-skills --no-prompt-templates --no-context-files`；旧 pi 0.87.1 会执行 `.pi/extensions`，是 A 备选的风险 |
| 9 | 项目上下文文件 | **PASS（关闭）**：包装器 `--no-context-files` 覆盖 `AGENTS.md`/`CLAUDE.md`；空挂载兜底 |
| 10 | 容器挂载 | **PENDING**：WSL Ubuntu-24.04 有 Docker 29.5.2，但 `registry.docker-cn.com` 超时且无本地镜像 |
| 11 | 代表性任务 | **部分**：工具写文件通过；祖先目录/共享目录只读挂载待容器验证 |
| 12 | 权限请求 | **PASS（无请求）**：svkozak 适配器不发 `session/request_permission`；边界是容器挂载与网络 |
| 13 | 清理 | 观察到 adapter 子进程被 SIGTERM 结束；容器孤儿清理待实现 |

## DeepSeek 实测配置

- provider：`deepseek`，`baseUrl=https://api.deepseek.com/v1`，`api=openai-completions`，`authHeader=true`。
- 模型：`deepseek/deepseek-flash`（自定义），成本元数据暂填 0；pi 自带目录还提供 `deepseek/deepseek-v4-pro`。
- 密钥只写在 git 忽略的 `spikes/05-pi/.agent/base/models.json`，不提交、不进工作区；产品实现按 [ADR-0011](../../docs/adr/0011-project-level-harness-credentials.md) 的**项目凭据**。
- svkozak 的 ACP auth 是 `pi_terminal_login`，但无头运行不需要调用它；pi 通过 `models.json` 的 `apiKey` 工作。

## 已确认的设计

- **默认适配器**：C（svkozak `pi-acp@0.0.36` + pi `1.9.0`）；A（automatalabs `0.9.4` + pi `0.87.1`）作为功能更全的备选。见 [ADR-0009](../../docs/adr/0009-pi-as-m1-harness.md)。
- **配置隔离**：包装器关闭项目 trust、扩展、技能、提示模板与上下文文件；容器空挂载兜底。见 [ADR-0010](../../docs/adr/0010-mask-project-config-in-harness-container.md)。
- **模型**：`configOptions` 的 model 值是 `provider/model`；角色卡的 `model` 字段按此格式写。

## 还需在实现阶段覆盖

1. 容器挂载：节点目录 rw、祖先与共享目录 ro、看不到其他项目；镜像需同时装 pi 与 `pi-acp`。
2. 成本：给自定义模型填真实单价，usage/cost 才能记账；或按 provider 价格表估算。
3. 适配器是 `0.0.x`：固定版本，保留一组 ACP 契约测试，升级显式验证。
4. 真实项目场景：长任务、compaction、session 恢复与孤儿进程清理。
