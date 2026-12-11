# 10: Windows 外部 HTTP runner 示例

**What to build:** 提供一个独立的外部 HTTP runner 示例（Node 脚本 + README），实现插件 manifest 的 HTTP 执行器契约：提交 operation、202+jobId、轮询、DELETE 取消、鉴权产物下载与 SHA-256；在 Windows 实验机上跑通并被平台工具节点调用。

**Blocked by:** 01 Executor 端口；02 工具节点接入引擎。

**Status:** ready-for-agent

- [ ] 示例 runner 可独立启动，接受 manifest 中的 operation 与 input。
- [ ] 异步作业：`202 + jobId`、状态轮询、取消、超时；日志与错误可读。
- [ ] 产物带 SHA-256；平台校验后落盘。
- [ ] 示例 manifest 与配置说明；域名白名单只含 runner 地址。
- [ ] Windows 上实际跑通一个工具节点（文档记录命令与结果）。
