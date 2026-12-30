# Cowoker pi harness

单节点智能体会话镜像（issue #3）。镜像内是固定的 pi `1.9.0` + `pi-acp@0.0.36`，平台通过 bind mount 与它交换文件，不经过 Docker attach。

## 构建

```bash
docker build -t cowoker/harness-pi:1.9.0 infra/harness
# 或
npm run build:harness
```

版本必须固定：适配器是 `0.0.x`，升级时要跑一遍 ACP 契约验证（见 `spikes/05-pi/RESULT.md`）。

## 挂载与目录

| 容器路径 | 内容 | 权限 |
|---|---|---|
| `/work` | 节点私有目录 | rw |
| `/upstream/<nodeId>` | 祖先节点目录 | ro |
| `/shared` | 项目共享目录 | ro |
| `/agent` | 每会话临时 pi 配置（`settings.json`、`models.json` 或 `auth.json`） | rw，会话结束删除 |
| `/control` | 执行说明、transcript、result | rw，保留 |
| `/work/.pi` | 空目录，遮蔽项目扩展 | ro |
| `/work/AGENTS.md` 等 | 空文件，遮蔽上下文文件 | ro |

`/agent` 里的凭据不会写进 `/work`，也不进日志。

## 环境变量

| 变量 | 说明 |
|---|---|
| `PI_CODING_AGENT_DIR` | pi 配置目录，固定 `/agent` |
| `PI_ACP_PI_COMMAND` | 固定 `/app/bin/pi-cowoker`；包装器加 `--no-approve --no-extensions --no-skills --no-prompt-templates --no-context-files` |
| `PI_SKIP_VERSION_CHECK` | `1`，避免 `session/new` 时联网查版本 |
| `COWOKER_SESSION_DIR` | `/control` |
| `COWOKER_RUN_ID` / `COWOKER_NODE_ID` | 诊断用 |

## 输入与输出

`/control/execution.json`（API 写入）：

```json
{
  "brief": { "runId": "...", "nodeId": "...", "roleCard": {}, "upstream": [], "sandbox": {} },
  "prompt": "# Cowoker 智能体会话 ...",
  "model": "deepseek/deepseek-flash",
  "cwd": "/work",
  "timeoutMs": 1800000
}
```

`/control/result.json`（harness 写入，成功与失败都写）：

```json
{
  "ok": true,
  "summary": "pi 会话完成：end_turn",
  "error": null,
  "stopReason": "end_turn",
  "sessionId": "...",
  "model": "deepseek/deepseek-flash",
  "usage": { "tokensUsed": 321, "contextSize": 128000, "costUsd": 0.01 },
  "toolCalls": 1,
  "updates": 4,
  "startedAt": "...",
  "endedAt": "...",
  "durationMs": 210
}
```

另有 `transcript.jsonl`（逐事件，字符串截断）与 `transcript.md`（助手输出、思考、按 `toolCallId` 聚合的工具调用）。API 只在审计里写一条会话摘要，用 `usage_records` 记录 token/成本，transcript 路径存在该行。

取消：容器收到 SIGTERM 后向适配器发送 ACP `session/cancel`，最多等 5 秒写出 `stopReason: "cancelled"` 的 `result.json` 并退出；超时由 Docker kill。

## 本地验证（无 Docker）

契约测试用一个假 ACP 适配器跑通整条会话（需要先安装依赖）：

```bash
cd infra/harness && npm install
npm test                 # 或从仓库根目录：npm run test:harness
```

手工调试时也可以指向任意 ACP 适配器：

```bash
COWOKER_SESSION_DIR=/tmp/session COWOKER_ADAPTER_PATH=/path/to/fake-adapter.mjs node src/session-runner.mjs
```

真实运行需要项目配置对应 provider 的凭据；内置 DeepSeek/OpenAI 可用 `api_key` 格式，其他 provider 可粘贴 `auth.json`，或粘贴含 `providers` 的完整 pi `models.json` 来配置自定义端点和模型。
