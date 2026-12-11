# Spike 04 — 工具插件执行器

## 要回答的问题

1. 同一份 manifest + operation 契约，能否同时覆盖 subprocess 与 HTTP 两种执行器？
2. 异步 job（202 + jobId）、轮询、超时、取消（DELETE）是否可用？
3. 产物落盘、SHA-256 校验、路径 jail 是否可强制执行？
4. 密钥注入（subprocess env / HTTP header）是否不落盘？

## 运行

```bash
npm start
```

无外部依赖、不需要 Docker。会在 `spikes/04-plugin/workspace/` 下创建隔离工作目录，并启动本地 mock HTTP runner（127.0.0.1:19090）。

## 用例

| 用例 | 断言 |
|---|---|
| `subprocess:success` | 产物写入、SHA-256 一致、密钥可见 |
| `subprocess:timeout` | 800ms 后杀掉子进程，抛 `TimeoutError` |
| `subprocess:path-jail` | 声明 `../escape.txt` 被拒绝，文件未写出 |
| `http:success` | 202→轮询→产物下载、SHA-256 一致、Authorization 生效 |
| `http:timeout` | 轮询超时后发 DELETE，抛 `TimeoutError` |
| `http:path-jail` | 返回 `../escape.txt` 被拒绝，文件未写出 |

## 未覆盖

- JSON Schema 校验、YAML manifest（spike 用 JSON）。
- 多产物、大文件流式、签名 URL、重试/幂等键。
- 真实 MATLAB/OpenFAST runner；本 spike 只用本地 runner 验证契约。
