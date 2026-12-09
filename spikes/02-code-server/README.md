# Spike 02 — 每节点 code-server

## 要回答的问题

1. 每节点一个 code-server 容器，启动到可用的时间是多少？
2. 单实例内存占用多少？4 个并发实例在目标机器上是否可接受？
3. iframe 鉴权、`.rounds` 只读挂载、共享目录读写是否按预期工作？
4. 两个容器同时写共享目录的同一文件，实际冲突表现是什么？

## 运行

```bash
# 需要 Docker（Windows 上装 Docker Desktop，启 WSL2 后端）
./measure.sh 1
./measure.sh 4

# 保留容器做手工检查
KEEP=1 ./measure.sh 4
```

镜像默认 `codercom/code-server:latest`；spike 通过后固定版本。工作目录 `spikes/02-code-server/workspace/` 会挂到 `/home/coder/project`，`workspace/rounds/` 只读挂到 `.rounds`。

## 通过标准（建议阈值，按目标机器调整）

- 单实例从 `docker run` 到 `/healthz` 可用 ≤ 8 秒。
- 单实例常驻内存 ≤ 500 MB。
- 4 实例在 8 GB 机器上全部健康，且主编排器仍有 ≥ 2 GB 余量。
- `.rounds` 内写入被拒绝；共享目录可写。
- 两个实例同时改同一文件：确认是“最后写入者胜”，并记录 mtime/内容变化。

## 当前状态

**未运行**：本机没有 Docker，也没有 WSL 发行版。装好 Docker Desktop 后执行上面的命令，把输出贴回或写进 `RESULT.md`。
