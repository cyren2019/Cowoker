# 工作区经同源子路径反代，由平台鉴权

code-server 的会话 cookie 是 `SameSite=Lax`，跨源 iframe 不会携带，所以**工作区**必须与平台同源。决定：每个**节点**一个 code-server 容器，只对节点承担者开放；nginx 以 `/workspace/{nodeId}/` 子路径反代，先用 `auth_request` 向 API 鉴权并按需启动容器，再按 Docker DNS 解析到容器；code-server 以 `--auth none` 运行且容器不发布端口。**项目负责人**与**系统管理员**不通过 IDE 查看**节点私有目录**，改用平台只读文件 API；按查看者区分的只读工作区留到 M3 权限矩阵。

## 考虑过的选项

- code-server 自带密码：iframe 里多一次登录，密码还要按节点管理。
- 每节点一个子域名：违反同源要求，证书与 cookie 都更复杂。
- 每个（节点, 查看者）一个容器：权限最精确，但打破“每节点一个容器”，成本随查看者增长。

## 后果

- nginx 必须用变量加 Docker DNS resolver 反代，不能写死 upstream；WebSocket 需要 upgrade 头与长超时。
- 打开工作区的第一个请求由 API 启动容器，可能等待 2–3 秒。
- 负责人/管理员只能读文件，看不到完整 IDE 工作区，这是 M1 的取舍。
