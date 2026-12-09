# Spike 02 结论 — 每节点 code-server

日期：2026-12-10
环境：WSL2 Ubuntu 26.04、Docker 29.10.1、13.51 GiB 内存上限
镜像：`codercom/code-server:latest` = **4.149.1**（Code 1.149.1），digest `sha256:1f1b0f56afa94fff5296af7e691b8590be72642c0723f9a9c4315c2906628baa`，约 1.59 GB
结果：**PASS（有约束）**

## 实测

| 项 | 结果 |
|---|---|
| 4 实例启动 | 全部健康 **2547 ms** |
| 单实例内存（空闲） | 58.6–59.1 MiB，CPU 0% |
| 挂载 | 容器用户 uid 1000(coder)；`/home/coder/project` 可写；`.rounds` 只读写入被拒 |
| 登录 | `POST /login` + password 设置 `HttpOnly; SameSite=Lax` 会话 cookie |
| iframe | login 无 XFO/CSP；app 有 CSP 但无 `frame-ancestors`，可被 iframe |
| 共享目录并发写 | 两容器同写同一文件 → **last-write-wins**，无冲突检测 |

## 约束与风险

1. **59 MiB 是空载基线**：打开编辑器、扩展宿主、语言服务后会显著上涨；M1 必须补“加载真实工作区后”的内存与启动数据。本 spike 只验证空载密度。
2. **必须同源反代**：会话 cookie 是 `SameSite=Lax`，跨站 iframe 不会携带；平台应把 code-server 反代到同一 origin 的路径下（同时处理 WebSocket）。iframe 本身没有被 XFO/CSP 阻止。
3. **直接 bind mount 没有乐观锁**：并发写是 last-write-wins；spec 说的“共享目录乐观锁”必须由文件服务或保存后冲突检测实现。
4. **镜像固定到 4.149.1**：`latest` 已解析为该版本；`measure.sh` 默认已改。
5. 本次跑在 WSL2 + `/mnt/d` 挂载；Linux 原生盘通常会更快，2547 ms 可视为偏保守。
6. 未测：WebSocket 反代、登录后的编辑器真实加载、多用户同时打开同一节点、闲置回收。

## 结论

每节点 code-server 在启动时间和空载密度上可行，不是 v1 的瓶颈。真正要在 M1 解决的是：同源反代、加载后内存、共享目录冲突检测。
