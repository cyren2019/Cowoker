# 03: 真实 pi harness 最小闭环

**What to build:** 一个智能体节点能在真实 pi 会话里执行。平台按角色卡模型解析**项目凭据**，解密后写入每会话临时配置目录，启动一个 pi 1.9.0 + svkozak pi-acp 的容器；agent 读取**节点私有目录**、执行任务、写**交付物**；平台记录 transcript 与 usage；harness 正常结束且必需输出存在时节点 `done`，否则 `failed`。缺凭据或预检失败时节点 `failed` 并给出可读原因。

**Blocked by:** 01 容器运行时与 AgentRuntime 端口；02 项目凭据。

**Status:** ready-for-agent

- [ ] 项目配置 DeepSeek 凭据后，一个智能体节点真实运行并写出交付物。
- [ ] session brief 包含节点、角色卡、运行/轮次、上游产物清单、输出声明与沙箱策略。
- [ ] transcript 按会话落盘，thought 与工具更新聚合；审计只记摘要，不逐条建行。
- [ ] usage 记录 tokens（可用时含 cost），可按运行/节点查询。
- [ ] 容器只挂节点私有目录 rw、祖先与**项目共享目录** ro、临时配置目录；项目 `.pi/` 与 `AGENTS.md` 通过包装器和空挂载关闭。
- [ ] 缺凭据、预检失败、harness 异常都有可读的节点错误。
- [ ] `fake` harness 只在非生产环境可选；smoke 不依赖真实凭据。
