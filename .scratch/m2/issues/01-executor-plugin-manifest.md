# 01: 工具插件 manifest 与 Executor 端口

**What to build:** 平台能从插件目录加载工具插件 manifest（YAML/JSON），校验 id/version/operations；提供统一 **Executor** 端口与 `subprocess`、`http` 两种实现，契约以 [spike 04](../../../spikes/04-plugin/RESULT.md) 为准：提交、异步 job 轮询、取消、超时、产物 SHA-256、路径 jail、密钥注入。

**Blocked by:** —

**Status:** ready-for-agent

- [ ] `PLUGINS_DIR`（默认 `data/plugins`）启动时加载 manifest；同一插件多版本可共存，重复 id+version 报错。
- [ ] manifest 字段按 v1-spec §10.2：operations（inputSchema/outputSchema/executor/artifacts/secrets）、permissions（network/filesystem）。
- [ ] subprocess：cwd=节点目录，stdin 单个 JSON，stdout 只允许一个 JSON，日志走 stderr，密钥进 env，超时杀进程树。
- [ ] http：POST 同步 200 或 202+jobId；退避轮询；超时发 DELETE；产物 URL 下载后校验 SHA-256。
- [ ] 平台侧统一路径 jail（拒绝绝对路径与 `..`）、必需产物 glob 检查、哈希校验；插件返回的路径不可信。
- [ ] `permissions.network` 作为 HTTP 域名白名单；未声明的域名拒绝。
- [ ] 密钥只注入、不打日志；manifest 解析错误有可读信息。
- [ ] 测试使用 fixture 插件与本地 HTTP 服务器覆盖成功、超时、取消、越界、哈希不一致。
