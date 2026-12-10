# 在 harness 容器内遮蔽项目配置与上下文文件

pi 的资源加载器会从 cwd 的 `.pi/` 读取扩展、技能、提示模板与设置，并从 cwd 及其祖先目录读取 `AGENTS.md`/`CLAUDE.md`。**节点私有目录**对承担者可写，等于允许注入扩展代码和系统提示；spike 已实测旧 pi（0.87.1）的 `.pi/extensions/probe.js` 在 `session/new` 时被执行。pi 1.9.0 在非交互模式下项目 trust 默认是 `ask`，会跳过受保护的项目资源，但 **上下文文件仍会加载**，且 agent dir 里保存的 trust 决定或 `defaultProjectTrust: always` 会放开。默认适配器 `pi-acp`（svkozak）通过 `PI_ACP_PI_COMMAND` 允许把 `pi` 包一层：包装器加 `--no-approve --no-extensions --no-skills --no-prompt-templates --no-context-files`。harness 容器同时用只读空目录覆盖 `/work/.pi`，用只读空文件覆盖 `AGENTS.override.md`、`AGENTS.md`、`AGENTS.MD`、`CLAUDE.md`、`CLAUDE.MD`，作为第二道防线。**工作区**（code-server）仍看到真实文件，只有 harness 视图被遮蔽。

## 考虑过的选项

- 只靠包装器关闭扩展：更直接，但适配器升级或 `PI_ACP_PI_COMMAND` 行为变化时会静默失效；保留空挂载兜底。
- 只靠空挂载：可行，但不阻止 pi 从祖先目录或 agent dir 读上下文文件；包装器同时关掉发现逻辑。
- 拒绝节点目录里的 `.pi/` 与上下文文件：会误伤合法文件，且只能挡会话开始时；工作区仍可创建。
- fork 适配器或改 pi 的资源加载器：更彻底，但 M1 维护成本高。
- 包装器加空挂载：M1 采用；不修改用户文件，也不依赖适配器内部实现。

## 后果

- 包装器必须随镜像交付并保持可执行；关闭参数要随 pi 版本复验。
- 包装器显式 `--no-approve`，即使临时 agent dir 里保存了 trust 决定也不放开项目资源；上下文文件另由 `--no-context-files` 关闭。
- harness 看不到节点目录自带的 `AGENTS.md`；必要的上下文必须由 **session brief** 提供。
- 遮蔽列表要跟随 pi 的资源加载器更新，并保留一条契约测试。
- 空挂载只针对节点目录中实际存在的 `.pi` 与上下文文件：对不存在的目标挂空文件会让 Docker 在节点目录里创建 0 字节占位文件；包装器始终负责关闭资源发现。
- 容器根与临时 agent dir 也不能有上下文文件或扩展。
- 这关闭了配置注入面，但 agent 仍可在容器内执行任意命令；边界仍是容器挂载与网络。
