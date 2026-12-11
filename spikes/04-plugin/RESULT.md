# Spike 04 结论 — 工具插件执行器

日期：2026-12-10
环境：Windows 10、Node 24.18.0；无 Docker
结果：**PASS 6/6**

## 实测

| 用例 | 结果 |
|---|---|
| `subprocess:success` | 产物写入、SHA-256 一致、`PLUGIN_TOKEN` 在 env 中可见 |
| `subprocess:timeout` | 800ms 后杀掉子进程，抛 `TimeoutError` |
| `subprocess:path-jail` | 声明 `../escape.txt` 被拒绝，文件未写出 |
| `http:success` | 202→轮询→产物下载、SHA-256 一致、Authorization 生效 |
| `http:timeout` | 轮询超时后发 DELETE，抛 `TimeoutError` |
| `http:path-jail` | 返回 `../escape.txt` 被拒绝，文件未写出 |

## 契约确认

- manifest 的 `operations[]` 同时描述 subprocess 与 HTTP，执行器字段足够。
- subprocess：stdin 传 input JSON；stdout 必须是一个 JSON 对象；日志走 stderr；cwd 是节点目录；密钥进 env。
- HTTP：POST 返回 200（同步完成）或 202 + jobId；平台轮询；超时发 DELETE；产物带 URL + SHA-256。
- 平台侧统一做：路径 jail（拒绝绝对路径与 `..`）、必需产物检查、SHA-256 计算与比对、产物落盘。

## 设计约束

1. **路径 jail 必须在平台侧执行**，不能信任插件返回的路径；在读取/下载之前就拒绝。
2. **subprocess 的 stdout 只允许一个 JSON 对象**，日志必须走 stderr；否则解析失败。
3. **HTTP 产物 URL 必须鉴权或签名**；spike 的 artifact 端点是公开的，生产不能这样。
4. **子进程超时要杀进程树**；spike 只杀直接子进程，Windows 上真实 runner 可能留下孙进程。
5. **必需产物匹配需要 glob**；spike 用精确路径，生产要支持声明式 glob。
6. **密钥只注入、不打日志**；生产需要加密存储与日志脱敏。

## 对 M2 的影响

- 执行器端口可以直接按这套契约实现；worker 负责 subprocess 与 HTTP 两种执行器。
- 异步 job 的 202/poll/DELETE 契约通过，OpenFAST/MATLAB 类长作业可按此接入。
- M2 需要补：进程树 kill、HTTP 产物鉴权、glob 匹配、JSON Schema 校验。

## 未覆盖

- JSON Schema 校验、YAML manifest（spike 用 JSON）。
- 多产物、大文件流式、签名 URL、重试/幂等键。
- 真实 MATLAB/OpenFAST runner。
