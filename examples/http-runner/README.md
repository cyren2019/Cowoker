# 外部 HTTP runner 示例（Windows）

本示例是一个零依赖的 Node HTTP 服务，实现 Cowoker 工具插件 manifest 的 **HTTP 执行器契约**（v1-spec §5.8、§10.2；平台实现见 `apps/api/src/executors.ts`）。它用于在没有 Docker 的 Windows 实验机上接入长作业工具（例如 MATLAB/OpenFAST runner）。

```
examples/http-runner/
├── server.mjs          # runner 服务与 CLI；createRunnerServer() 供测试使用
├── plugins/
│   └── manifest.yaml   # 平台安装的插件 manifest（executor: http）
├── tool-node.json      # 工具节点配置示例
├── payload.json        # 供 curl --data-binary 使用的请求体（避免控制台编码问题）
├── test/
│   └── contract.test.mjs  # node:test 契约测试（临时端口，无 Docker）
└── README.md
```

## 契约

| 平台调用 | 示例 runner 行为 |
|---|---|
| `POST /operations/report` | `200` 同步完成 `{result, artifacts}`；或 `202 {jobId}` 异步受理 |
| `GET /jobs/{jobId}` | `{"status":"running"}` / `{"status":"completed", result, artifacts}` / `{"status":"failed", error}` |
| `DELETE /jobs/{jobId}` | 取消作业，`204`；对已完成/已取消作业幂等，未知作业 `404` |
| `GET {artifact.url}` | 返回产物字节，带 `x-artifact-sha256`；URL 必须带 token |
| `POST` 鉴权 | `Authorization: Bearer <PLUGIN_TOKEN>`；缺失或错误返回 `401` |

产物同时提供 SHA-256 的三种形式：

- `artifacts[].sha256`（平台据此校验后落盘）；
- 下载响应头 `x-artifact-sha256`；
- sidecar：`{artifact.url}.sha256`（在路径后追加 `.sha256`，仍带 token）。

> 平台下载产物时不发送 `Authorization`（`executors.ts` 的 `collectArtifacts`），所以示例把 token 放进产物 URL 的查询参数。**生产环境应改用短时效签名 URL**，不要把长期密钥放在 URL 里。

## 快速开始（Git Bash）

```bash
# 终端 1：启动 runner（默认 127.0.0.1:19090）
PLUGIN_TOKEN=local-demo-token npm run runner:example

# 终端 2：健康检查
curl -s http://127.0.0.1:19090/health
# {"ok":true,"jobs":0}
```

PowerShell：

```powershell
$env:PLUGIN_TOKEN = "local-demo-token"
npm run runner:example
```

可选环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PLUGIN_TOKEN` / `HTTP_RUNNER_TOKEN` | 无（必填） | 平台注入的插件密钥；未设置时 runner 拒绝启动 |
| `HTTP_RUNNER_PORT` | `19090` | 监听端口；`0` 表示随机端口 |
| `HTTP_RUNNER_JOB_TIMEOUT_MS` | `120000` | runner 侧单个异步作业的超时；超时后状态 `failed` |
| `HTTP_RUNNER_ASYNC_DELAY_MS` | `1000` | 输入省略 `delayMs` 时异步作业的默认时长 |

### 同步调用

```bash
curl -s -X POST http://127.0.0.1:19090/operations/report \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer local-demo-token' \
  --data-binary @examples/http-runner/payload.json
```

`payload.json` 默认是异步模式；同步可改用：

```json
{ "label": "windows-demo", "mode": "sync" }
```

### 异步调用：202 → 轮询 → 取消

```bash
ACCEPTED=$(curl -s -X POST http://127.0.0.1:19090/operations/report \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer local-demo-token' \
  --data-binary @examples/http-runner/payload.json)
echo "$ACCEPTED"
# {"jobId":"job-..."}

JOB=$(node -e 'console.log(JSON.parse(process.argv[1]).jobId)' "$ACCEPTED")
curl -s "http://127.0.0.1:19090/jobs/$JOB"     # {"status":"running",...}
# 约 0.8s 后
curl -s "http://127.0.0.1:19090/jobs/$JOB"     # {"status":"completed",...}

# 取消（对长作业）
curl -s -o /dev/null -w '%{http_code}\n' -X DELETE "http://127.0.0.1:19090/jobs/$JOB"
# 204
curl -s "http://127.0.0.1:19090/jobs/$JOB"
# {"status":"failed","error":"作业已取消"}
```

失败与超时也可读：

- `{"fail":true}`：同步返回 `500 {"error":"模拟作业失败：输入 fail=true"}`；异步作业结束后 `status:"failed"`。
- runner 侧作业超过 `jobTimeoutMs`：`{"status":"failed","error":"作业超时（超过 …ms）"}`。
- 平台侧超时由 manifest 的 `timeoutSeconds` / 节点 `timeoutSeconds` 控制；平台超时会向 runner 发 `DELETE`（已有测试覆盖）。
- 非法输入（`mode` 非 sync/async、`label` 为空、`delayMs` 越界、请求体不是 JSON）返回 `400` 中文原因。

## 安装到平台

`manifest.yaml` 直接放在 `PLUGINS_DIR` 下。默认 `PLUGINS_DIR` 是 `<DATA_DIR>/plugins`（`apps/api/src/paths.ts`）。

```bash
# 复制 manifest（API 启动时加载；安装后需重启 API）
mkdir -p data/plugins
cp examples/http-runner/plugins/manifest.yaml data/plugins/
```

或让 `PLUGINS_DIR` 直接指向示例的 `plugins/` 目录（**只指向 `plugins/`**；`PluginRegistry` 会把该目录下每个 `.yaml/.yml/.json` 都当作 manifest，指向上级目录会误读 `tool-node.json`）：

```bash
PLUGINS_DIR="d:/Code/13 Cowoker/.worktrees/t21-http-runner/examples/http-runner/plugins" npm run dev:api
```

### 项目凭据

manifest 声明 `secrets: [PLUGIN_TOKEN]`，executor 用 `Authorization: Bearer ${PLUGIN_TOKEN}`。项目里需要保存同名插件凭据：

```bash
curl -s -X PUT http://127.0.0.1:3001/api/projects/<projectId>/credentials/http_runner \
  -H 'content-type: application/json' \
  -d '{"secret":"local-demo-token","format":"api_key"}'
```

工具节点的 `secrets` 把插件密钥名映射到凭据 provider（provider 只能是小写字母开头）：

```json
"secrets": { "PLUGIN_TOKEN": "http_runner" }
```

### 工具节点配置

把 `examples/http-runner/tool-node.json` 作为流水线图的一个 `tool` 节点。关键字段：

```json
{
  "id": "report",
  "type": "tool",
  "pluginId": "example.http-runner",
  "pluginVersion": "1.0.0",
  "operationId": "report",
  "inputs": { "label": "Windows 工具节点示例", "mode": "async", "delayMs": 1000 },
  "secrets": { "PLUGIN_TOKEN": "http_runner" },
  "timeoutSeconds": 30,
  "outputs": [{ "name": "report", "glob": "results/report.json", "required": true }]
}
```

运行后节点状态应为 `ready → running → waiting_external → done`，产物落在
`<DATA_DIR>/projects/<projectId>/nodes/report/results/report.json`，平台校验 SHA-256 后写入。

manifest 的域名白名单只包含 runner 主机：

```yaml
permissions:
  network: [127.0.0.1]
```

## Windows 注意事项

1. **用 `127.0.0.1`，不要用 `localhost`**。runner 绑定 IPv4 `127.0.0.1`；Windows 上 Node 可能把 `localhost` 解析到 `::1`，而平台白名单按 URL hostname 字符串精确比较。manifest 的 `endpoint` 与 `permissions.network` 都写成 `127.0.0.1`。
2. **`PLUGINS_DIR` 只指向 manifest 所在目录**，不要指向 `examples/http-runner` 本身（同级还有 `tool-node.json`，会被 registry 当作 manifest 解析而报错）。路径可用正斜杠。
3. **环境变量**：Git Bash 用 `PLUGIN_TOKEN=... npm run ...`；PowerShell 先 `$env:PLUGIN_TOKEN = "..."`。runner 的 token 必须与项目凭据里的密钥完全一致。
4. **中文请求体编码**：Git Bash 下 `curl -d '{"label":"中文"}'` 可能按控制台代码页发送，服务端会收到乱码（实测出现 `Windows ͬ��ʾ��`）。请把 JSON 写成 UTF-8 文件并用 `--data-binary @payload.json`（本仓库的 `payload.json` 即为此用途）。
5. **MSYS 路径转换**：本示例不需要 Docker。若用 Docker Compose 跑平台，传 `-v`、`-e` 容器内绝对路径时需加 `MSYS_NO_PATHCONV=1`（见根 `AGENTS.md`）。
6. **停止后台 runner**：Ctrl+C 正常退出。若进程仍残留，按端口找 PID 后用 `Stop-Process` 结束；在 Git Bash 里直接 `taskkill /PID` 可能被 MSYS 改写成路径，可用 `MSYS_NO_PATHCONV=1 taskkill //PID <pid> //F` 或 PowerShell。

## 测试

```bash
npm run runner:test     # node:test，10 个契约测试，临时端口，无 Docker
npm run check           # 类型检查 + 全部测试；其中包含平台侧契约测试
```

- `examples/http-runner/test/contract.test.mjs`（10 个）覆盖：同步 200 + 确定性产物 + SHA-256；Bearer 鉴权拒绝；产物 token + sidecar/响应头；202 → running → completed；省略 `delayMs` 时的默认延迟；DELETE 取消与幂等；runner 侧超时；同步/异步失败原因；非法输入 400；请求日志可读。
- `apps/api/src/executors-example.test.ts`（4 个）用真实的 `ToolExecutor` 和示例 `manifest.yaml` 驱动示例 runner：manifest 可加载且白名单正确；同步完成并落盘；202 + 轮询完成并落盘；平台超时后向 runner 发 DELETE 并看到作业取消。
- `npm run check` 实测：API 396 个测试通过（含新增 4 个），harness 2 通过、1 跳过（Windows 无信号，既有用例）。

## 实测记录（2026-12-11，Windows 11 Pro 10.0.22621，Node v24.13.0，Git Bash）

### 1) 直接运行 runner

```bash
PLUGIN_TOKEN=local-demo-token node examples/http-runner/server.mjs
```

实测（节选）：

```
GET /health → {"ok":true,"jobs":0}
POST /operations/report 200（sync）
  sha256=d59d2636de345ccc4663b987aba37ad18590a3b6cb716acf1e35f1a326887b8a
  下载响应头 x-artifact-sha256 与之相同；sha256sum 一致
POST /operations/report 202 job=job-14995c43-…
GET /jobs/<id> → status running
GET /jobs/<id>（1.1s 后）→ status completed
  产物 sha256=d59d…（同步）/ 517dd40633fd41984ebcfd6b6926c5e22af13bc206de76cfecfcfacdc1aa84a3（异步），下载后 sha256sum 一致
DELETE /jobs/<id> → 204
GET /jobs/<id> → {"status":"failed","error":"作业已取消"}
无 token POST → 401
```

### 2) 平台工具节点（真实 Postgres + 真实 HTTP runner）

环境：Docker 27.4.0，`postgres:17-alpine` 健康；API 以 `AGENT_RUNTIME=fake` 启动（该流水线只有工具节点，不需要智能体）；`PLUGINS_DIR` 指向 `examples/http-runner/plugins`；runner 的 `PLUGIN_TOKEN=e2e-runner-token`，项目凭据 provider 为 `http_runner`，节点输入 `{label:"平台 e2e", mode:"async", delayMs:800}`。

启动命令（节选，实际使用独立 compose 项目名避免污染）：

```bash
POSTGRES_PASSWORD=… ADMIN_PASSWORD=… COWOKER_SECRET_KEY=… \
  docker compose -p t21e2e -f infra/docker-compose.yml up -d postgres --wait

DATABASE_URL=postgres://cowoker:…@127.0.0.1:5433/cowoker \
  ADMIN_PASSWORD=… COWOKER_SECRET_KEY=… NODE_ENV=development AGENT_RUNTIME=fake \
  PLUGINS_DIR="d:/Code/13 Cowoker/.worktrees/t21-http-runner/examples/http-runner/plugins" \
  DATA_DIR="…/.tmp-e2e/data" PORT=3101 node scripts/dev-api.mjs

PLUGIN_TOKEN=e2e-runner-token node examples/http-runner/server.mjs
```

通过 API 登录、创建项目、保存 `http_runner` 凭据、保存单工具节点流水线、创建运行并轮询。实测输出：

```
PASS 登录 (201)
PASS 创建项目 (201)
PASS 保存插件凭据 http_runner (200)
PASS 保存工具节点流水线 (200)
PASS 创建运行 (201)
观测到的节点状态：ready → running → waiting_external → done
PASS 工具节点完成（实际 done）
PASS 运行完成（实际 completed）
PASS 观测到等待外部作业（202 + jobId）
PASS 节点结果含外部 jobId（job-c3e6a542-…）
PASS 事件流含 node.done
PASS 事件产物路径（results/report.json）
PASS 落盘产物 SHA-256 一致（0863770844bd17b5bf2261ab6115473abd13547b43efe9d4f4dffdd64a9d1a61）
PASS 产物内容来自输入
PASS 节点结果 jobId 与产物一致
产物已落盘：…/data/projects/<projectId>/nodes/report/results/report.json
全部通过
```

runner 日志同时显示 `202`、两次 `GET /jobs/... 200 running`、`completed`，以及平台下载产物的
`GET /artifacts/.../report.json 200 sha256=086377…`。验证完毕后已停止 API/runner 并执行
`docker compose -p t21e2e … down -v` 清理。

## 未覆盖 / 生产注意

- 示例的产物鉴权是 `?token=` 查询参数，仅用于演示；生产请换成短时效签名 URL，并把 token 从日志中脱敏。
- 没有实现幂等键、重试、分片/大文件流式、多产物与队列持久化；作业只存在内存中，进程重启即丢失（平台侧会对已受理作业做恢复/取消处理）。
- 示例不执行真实外部工具；替换 `generateReport` 与产物写入即可接入实际 runner。