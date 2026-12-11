# Spike 05 — pi ACP 接入与配置隔离

> 状态：PASS（有约束）：DeepSeek Flash 跑通 prompt/工具/cancel/usage；容器挂载待验证 · 时间盒：1 天 · 日期：2026-12-10

## 要回答的问题

1. 第三方 ACP 适配器能否无头驱动 pi：initialize、session/new、prompt、流式、工具调用、cancel、usage？
2. 能否把 pi 的配置隔离到 `PI_CODING_AGENT_DIR`，并关闭扩展、技能、上下文文件与项目 `.pi/`？
3. 能否列出并选择模型，读到可记账的 usage/cost？
4. 容器挂载（节点 rw、祖先与共享 ro）是否成立，agent 看不到其他项目的数据？
5. 一条代表性任务的输出质量、耗时与成本是否可接受？

## 候选适配器

| 代号 | 包 | 许可 | 说明 |
|---|---|---|---|
| A | `@automatalabs/pi-acp` | Apache-2.0 | Node ≥22.19；in-process SDK；ACP v1；实现权限请求与 MCP；固定 pi `0.87.1` |
| B | `@victor-software-house/pi-acp` | MIT | 要求 Bun（`engines.bun >=1.3`）；流式/用量/模型配置/resume；不实现权限请求；固定 pi `^0.75.3` |
| C | `pi-acp`（svkozak） | MIT | **默认**；Node ≥22；spawns `pi --mode rpc`；要求 pi **0.99.0+**（无上限）；无 thought stream、MCP 未接线、无 ACP 权限请求；已验证 pi `1.9.0` 的 initialize/session/configOptions |
| 回退 | pi `--mode rpc` | MIT | 官方 JSONL；引入第二种线协议，只在 A/B/C 都失败时考虑，并需改 ADR-0004 |

## 环境事实（2026-12-10）

- Node 24.13.0，npm 11.19.0。
- Docker CLI 27.4.0（Windows，引擎未启动）；引擎 29.5.2 在 WSL `Ubuntu-24.04`；镜像仓库 `registry.docker-cn.com` 超时，暂无本地镜像。
- pi 最新 `1.9.0`（Node ≥22.19）；默认 C 用 `1.9.0`，备选 A 固定 `0.87.1`，B 固定 `^0.75.3` 且要求 Bun。
- A 的 ACP SDK 是 `1.5.0`，C 是 `0.26.0`，我们的客户端是 `2.13.2`；协议都是 v1，initialize 已验证兼容。
- 凭据：DeepSeek 的 key 写在 git 忽略的 `.agent/base/models.json`（自定义 provider），不提交；产品实现按 [ADR-0011](../../docs/adr/0011-project-level-harness-credentials.md) 的**项目凭据**。

## 当前发现（2026-12-10）

- A 的 initialize 与 session/new **通过**：协议 v1，auth `pi-stored-credentials`，`configOptions` 暴露 model 与 thinkingLevel；默认 `anthropic/claude-opus-4-8` / `medium`。
- **C 在 pi `1.9.0` 上全通**：initialize/session、model 与 thought_level、prompt、工具调用、cancel、usage。DeepSeek Flash 实测：prompt 1.6 秒、`end_turn`；工具 write+bash 3.1 秒、写出 `note.txt`；cancel 0.96 秒、`cancelled`；usage 1540–1754 / 128000 tokens。
- **C 的配置隔离**：pi 1.9.0 非交互项目 trust 默认 `ask`，项目扩展默认不执行；但 `AGENTS.md` 不受 trust 保护。`candidates/svkozak/bin/pi-cowoker.*` 包装器加 `--no-approve --no-extensions --no-skills --no-prompt-templates --no-context-files`，容器空挂载再兜底。
- **旧 pi 的风险**：A 的 pi 0.87.1 会执行节点目录里的 `.pi/extensions/probe.js`；这是选择 C 的一个理由。
- 容器挂载 **未验证**：WSL Ubuntu-24.04 有 Docker 29.5.2，但镜像仓库超时且无本地镜像。
- 详见 [RESULT.md](RESULT.md)。

## 测试矩阵

| # | 测试 | 通过标准 | 必测 |
|---|---|---|---|
| 1 | 启动与 initialize | 适配器起得来；`protocolVersion=1` | C |
| 2 | 基础 prompt | 流式文本，`stopReason=end_turn` | C |
| 3 | 工具调用 | 在节点目录写出文件；`tool_call` 更新可见 | C |
| 4 | cancel | 首个 chunk 后取消，`stopReason=cancelled` | C |
| 5 | usage | `usage_update` 上报 tokens；cost 可选 | C |
| 6 | 模型 | 能列出并切到 `provider/model`，提示词用该模型 | C |
| 7 | 配置隔离 | 不加载宿主扩展/hooks；基础目录只含 auth/models/settings | C |
| 8 | 项目 `.pi/` 与上下文文件 | 节点目录放 `.pi` 扩展探针与 `AGENTS.md`，不执行/不注入 | C |
| 9 | 容器挂载 | 节点 rw；祖先与共享 ro；看不到 `/data` 其他项目 | C |
| 10 | 代表性任务 | 读祖先 `spec.md` + 本节点 `input.txt`，写 `output.md`；<5 分钟；记录成本 | C |
| 11 | 权限请求 | C 不发；A 会发 `session/request_permission`；记录差异 | C/A |
| 12 | 清理 | cancel/kill 后无孤儿进程或容器 | C |

C 在 5/6/7/8 任一项失败时，用 A 重跑该项；A 通过则切 A（功能更全，但 pi 固定 0.87.1）。

## 配置隔离步骤

1. 在仓库外建基础目录 `pi-agent-base/`，只放 `auth.json`（或由 `ANTHROPIC_API_KEY` 注入）与最小 `models.json`、`settings.json`；不复制宿主 `settings`、扩展、技能、`sessions/`。
2. 每个会话复制一份到 `pi-session-*/`，设置 `PI_CODING_AGENT_DIR` 指向它；会话结束删除。
3. 适配器当前不暴露关闭开关，按 ADR-0010 在 harness 容器内用只读空目录覆盖 `/work/.pi`、用只读空文件覆盖 `AGENTS.override.md`、`AGENTS.md`、`AGENTS.MD`、`CLAUDE.md`、`CLAUDE.MD`。
4. 在节点目录放 `.pi/extensions/probe.js` 与 `AGENTS.md`；跑完检查标记文件不存在。若遮蔽后仍被加载，判失败。

## 容器步骤

- 镜像：`node:24-slim` + 固定版本的 pi 与适配器；不装宿主扩展。
- 挂载：`pi-agent-base` 或 `pi-session-*` rw、节点目录 rw、祖先目录 ro、共享目录 ro；cwd = 节点目录。
- ACP 客户端在宿主，通过 `docker run --rm -i` 的 stdin/stdout 通信；网络保持出站可用。

## 如何继续

```bash
cd spikes/05-pi
# 凭据：DeepSeek key 已写在 .agent/base/models.json（git 忽略）；也可放 pi 的 auth.json

# 默认 C：svkozak pi-acp + pi 1.9.0
C_ADAPTER=candidates/svkozak/node_modules/pi-acp/dist/index.js
C_PATH=candidates/svkozak/node_modules/.bin
C_PI=candidates/svkozak/bin/pi-cowoker.cmd

node src/client.mjs basic  --adapter-path=$C_ADAPTER --path-prepend=$C_PATH --pi-command=$C_PI --model=deepseek/deepseek-flash
node src/client.mjs tool   --adapter-path=$C_ADAPTER --path-prepend=$C_PATH --pi-command=$C_PI --model=deepseek/deepseek-flash
node src/client.mjs cancel --adapter-path=$C_ADAPTER --path-prepend=$C_PATH --pi-command=$C_PI --model=deepseek/deepseek-flash
node src/client.mjs usage  --adapter-path=$C_ADAPTER --path-prepend=$C_PATH --pi-command=$C_PI --model=deepseek/deepseek-flash
node src/client.mjs model  --adapter-path=$C_ADAPTER --path-prepend=$C_PATH
node src/client.mjs isolation --adapter-path=$C_ADAPTER --path-prepend=$C_PATH --pi-command=$C_PI

# 容器（需要可用的 Docker 引擎与 node:24-slim 镜像）
docker build -t cowoker-pi-spike:local .
node src/client.mjs isolation --docker
# 本机引擎在 WSL：
node src/client.mjs isolation --docker-wsl
```

客户端只把 `.agent/base` 里的 `auth.json`/`models.json`/`settings.json` 复制到 `.agent/session`，不读取宿主 `~/.pi/agent`。DeepSeek 的 key 在 `models.json` 里，目录被 git 忽略。

## 结论与回退

- C 已通过 1–8；容器挂载（9）待验证 → 进入 `/to-tickets`，容器限制作为实现票的通过条件。
- C 在 5/6/7/8 失败、A 通过 → 切 A（功能更全，但 pi 固定 0.87.1）；B 只有在容器里加 Bun 可接受时才考虑。
- C/A 都过不了 ACP 核心（1–4）→ 回退 Claude 作为 M1 harness，pi 记入 M2；或评估 pi 原生 RPC（需改 ADR-0004）。
- 7/8 隔离失败 → 阻塞，不进入实现；先解决注入面。

## 交付

- `spikes/05-pi/RESULT.md`：版本、C/A 每项通过情况、成本、代表性任务输出、建议。
- 回写 `spikes/README.md` 状态表与 [ADR-0009](../../docs/adr/0009-pi-as-m1-harness.md) 的状态。
