# SmartRouter 3.1 架构

Windows 客户端负责交互和本机工作区。网关检查 Key 和项目归属，CloudCLI 管理远程会话，Codex 在 VPS 工作账户中运行。管理端通过独立的 SSH 连接部署和维护服务。

```text
SmartRouter Client ── HTTPS / WSS :443 ── 网关 ── CloudCLI ── Codex
        │                                  │                     │
        │       本机 SSH 流量复用现有 WSS    └──── VPS 回环 SSH ─────┘
        ├── 本机 sshd（回环地址）
        └── Windows 项目 · Git / 文件 / ConPTY

SmartRouter Manager ── SSH ── VPS 部署脚本、网关控制接口和探测脚本
Let's Encrypt ── HTTP-01 :80 ── 网关
```

## 目录和构建

| 路径 | 职责 |
| --- | --- |
| `apps/client/src/main` | Electron 窗口、Key、TLS、断线重连、主机回连、工作区 IPC、浏览器 |
| `apps/client/src/preload`、`shared` | 受限桥接接口、事件契约、请求类型及输入检查 |
| `apps/client/src/renderer/src` | React 桌面外壳、对话、工具卡片、富文本、Git、终端和 Skills |
| `apps/manager`、`packages/core` | 服务器清单、SSH 会话、任务日志、部署维护、网关及监控 |
| `apps/gateway` | Node.js 网关、权限边界、入队、转发、证书、回连和用量 |
| `vps/agent`、`vps/probes`、`vps/gateway` | Ubuntu 侧部署、诊断、网关安装和插话钩子 |
| `apps/mobile` | 复用渲染器的移动端外壳与网页版 |

应用使用 Electron 39、React 19、TypeScript、Ant Design 6 和 Lucide。构建 Windows 包使用 electron-vite 和 electron-builder。管理端构建先编译移动网页版，由网关打包脚本压缩嵌入，再由管理端嵌入网关和部署脚本。修改网关后需从仓库根目录运行 `pnpm build:manager` 或 `pnpm dist:manager`。

## Windows 工作区

- `shell/controller.tsx` 按 Key 隔离窗口状态。项目、对话、归档和执行中任务以网关数据为准。置顶、折叠和未读记录在本机。切换 Key 时卸载对应的界面，清理终端和本地预览。
- `conversation/` 处理消息、工具、附件、提问、计划、草稿、搜索和后续消息。新对话首条消息发送时才创建会话，独立对话会分配自己的 VPS 目录。侧边对话拥有独立草稿与会话标识。
- `workspaceIpc.ts` 和 `workspaceGateway.ts` 负责校验调用者和本机关联。可信工作区以用户选择的本机路径为依据。独立对话无法取得本机工作区权限。仅 VPS 项目须通过本机目录选择器重新绑定、退出仅服务器模式后才能取得本机权限。
- `projectAccess.ts` 把决定保存到 Windows 用户的应用数据目录。记录按公开 Key 标识、网关、项目和绑定路径隔离。完全访问还会核对目录的真实路径和文件系统身份。普通草稿和模型偏好不携带授权。重置或降级会阻止旧的完全访问队列继续执行。
- `workspace/` 中的文件树和标签共用一套选择状态。主视图与全屏共用当前文件和滚动位置，查找快捷键按焦点路由。编辑器内的查找、跳转、撤销和保存优先处理当前文件。
- Windows 构建单独打包 `workspace/InlineEditor.tsx` 和 CodeMirror 6，首次编辑才加载。`fileDrafts.ts` 在当前连接的内存里按项目、目录和文件保留文档、选择区和撤销历史。关闭标签、关闭窗口和切换连接都会核对所有未保存内容。编辑状态不写入偏好文件，不上传 VPS。保存按发起时的文档版本结算，写入时继续输入的内容仍标记为未保存。
- 文件读写、Git 和进程都在主进程执行。编辑普通 UTF-8 文件时校验打开时的版本，避免无提示覆盖外部更改。Git 对比、提交、分支、工作树与推送依赖系统 Git。按块暂存和取消暂存会验证工作区与索引版本，再用完整索引前像应用选定的差异，支持中文和空格路径。若 Git 对 CRLF 执行规范化，仅在内容与目标 Git 对象标识完全相符时使用 LF 进行校验。推送须确认目标，限制为同名普通分支。PR 跳转至 GitHub 对比页。
- 终端使用 `@xterm/xterm` 和 `node-pty`。Windows x64 安装包将本机扩展解包到 `app.asar.unpacked`。关闭终端会结束关联进程，隐藏终端面板会保留会话。
- 本地预览使用独立沙箱中的 WebContentsView 和临时分区，仅允许回环地址与同源资源。预览站点没有主窗口的 IPC 能力。
- 安装程序注册 `smartrouter://chat/<keyId>/<projectId>/<sessionId>`。链接只含公开标识，不能向客户端传递 Key 秘密、文件路径、命令或要发送的文本。主进程和渲染器检查当前连接和对话归属，其他连接的链接不能切换账户。

## 服务和权限

- 网关只提供 Codex。列表、归档、对话和用量按归属过滤。非 Codex 的历史数据保留在原服务中。旧 Key 不会因为升级自动获得未授予的权限。
- `cf2.` Key 包含网关地址、秘密和名称。管理端在本机生成秘密，网关保存摘要。桌面应用用 Windows DPAPI 保存敏感配置。多个 Key 共享 Linux 工作用户，应用内归属检查无法隔离同一系统账户的任意代码执行。
- 绑定电脑的会话需要回连就绪。服务器通过回环 SSH 端口接入网关，网关与 Windows 客户端在现有 WSS 上复用二进制数据帧。客户端随后连接本机 sshd。项目说明和挂载目录由 `apps/gateway/src/chat.ts` 生成，修改说明后需更新 `GUIDANCE_VERSION`。
- `acceptEdits` 用于 VPS 工作区写入，一般禁止命令联网。要通过 SSH 操作 Windows，可能需要主动选择 `bypassPermissions`，它会放开整个远端工作账户的权限，本机命令也可能访问选定目录以外的位置。客户端对话权限与本地工作区的信任单独管理。
- 网关通过 `codex app-server` 查询技能和订阅限额，目录和功能由已安装的 Codex 决定。项目技能写入 VPS 项目的 `.agents/skills`。只向当前 Key 返回允许的技能，系统技能和多人共用的用户技能限制修改。用量从工作账户的 `.codex/sessions` 日志按项目路径汇总，价格表只用于估算。服务器端助手记录自己写入的模型及元数据快照，后续更新保留来源无法确认或用户已改写的自定义条目。

## 连接和任务生命周期

- 管理端使用 `ssh2` 维护连接。遇到未知或变更的主机指纹时等待确认。部署任务在 VPS 后台执行，管理端可从日志偏移继续读取。更新网关会重启服务。签发、权限、限额和用量重置等写入操作核对网关运行时版本。
- 网关使用 IP 证书，经 TCP 80 验证、443 服务，定期续期并热更新。电脑客户端验证内置的根证书与目标 IP。
- 客户端将尚未确认的消息保存在发件箱。临时 HTTP 错误会触发退避重试，401 则要求更新 Key。SSH 探测和本机文件选择绑定到当前连接，切换 Key 后不再处理旧连接的结果。本机登记超时或被拒绝时可从设置重试。重连时重新订阅，按序恢复会话，网关按消息 ID 去重。退出、关机或长时间断连时网关可停止桌面任务。
- `stopguard.ts` 先向 CloudCLI 重发停止请求。只有命令行和打开的 rollout 文件都证明归属后，才会向相应 Codex SDK 进程发送终止信号。不会按进程名批量结束会话。
- `vps/agent/codex-context.mjs` 校验 CloudCLI 和 SDK 的版本、入口及发布文件摘要。兼容环境可使用按模型保存的上下文和压缩参数。原生模式由 `codex-turn.mjs` 在同一个 stdio App Server 进程里启动和补充一轮任务。网关按会话分配本轮随机标识，原生线程 ID 和 turn ID 从当前进程取得。补充没有调整模型、权限或速度的能力。
- 在计划模式中，`codex-turn.mjs` 按运行实例分配随机问题 ID，核对会话、问题、轮次与答案。只将用户选择的答案传回该进程的 `item/tool/requestUserInput`。待答状态复用原有 WebSocket 订阅，回答不会提升工具权限。工作线程停止后旧答复失效。项目移交时按派发时记录的路径取消原所有者的任务，其他项目继续运行。
- `turns.ts` 串行处理同轮补充。仅明确错过本轮的请求可以在正常结束后由一个客户端按工作区权限合并补发。未确认的请求留给用户核查，避免重复执行。旧环境由 `interject.ts` 和 `vps/gateway/interject_hook.py` 在工具或停止回调送达。客户端下一轮队列独立于网关的并发排队。
- `goals.ts` 和 `compact.ts` 检查线程、项目和在途任务。原生压缩独占会话，必须收到对应压缩项和成功的终止事件。仅关闭之前的聊天连接不能取消另一个仍在线的 HTTP 压缩请求。
- `tiers.ts` 根据账户、配置和实际模型清单显示速度入口，运行前再次核对。新通路使用单轮 `serviceTierForTurn`。没有主动选择 Fast 时显式传标准速度。详见 [运行环境](CODEX_RUNTIME.md)。
- 定时消息的存储和调度由 CloudCLI 完成，网关限制归属、时间和选项。新建的单次定时消息只使用工作区权限。旧的完全访问任务会标示风险，需要手动取消后再创建。
- 附件上传到 CloudCLI，网关保存归属和过期时间。经网关上传的附件约三天后自动清理。

## 数据位置

- 管理端：`%APPDATA%\SmartRouter Manager`（服务器登录信息用 Windows DPAPI 加密）；客户端：`%APPDATA%\SmartRouter Client`（Key 同样加密）。1.23 及以前软件名是中文，装过的电脑继续用原来的 `%APPDATA%\SmartRouter管理端`、`%APPDATA%\SmartRouter客户端`。改名前的 `claudefans` 目录在首次启动时自动复制过来，旧目录保留。
- 本机远程控制：`C:\ProgramData\claudefans\hostbridge`（只监听 127.0.0.1、只允许公钥登录、只允许当前用户的 sshd）。
- 服务器上的本机远程控制配置：`~/.ssh/claudefans-hosts/<keyId>/`（登录密钥、固定指纹的 known_hosts、ssh 配置）。配置开启连接复用（控制套接字 `cm`，空闲 10 分钟断开），一次任务里的命令共用一条回连通道。
- 网关证书：状态目录下的 `acme/`（Let's Encrypt 账户私钥 `account.pem`、服务器私钥 `key.pem`、证书链 `cert.pem`）。0.18.0 以前的 `ca.pem`、`anchor.pem` 等不再使用。
- 网关：程序 `/opt/claudefans/gateway`，清单 `/etc/claudefans/gateway.json`，配置 `~/.config/claudefans-gateway`，状态 `~/.local/state/claudefans-gateway`，systemd 单元 `claudefans-gateway`。
- 网关状态目录里的 `uploads.json` 记录附件归属与上传时间（附件本身在 CloudCLI 的 `~/.cloudcli/assets`，三天后删除）；`interject/` 是插话收件箱。
- 服务器上的项目目录：`~/claudefans-projects/<keyId>/<名称>-<随机 6 位>`。
- 手机：Key 在 Android Keystore 加密后存在应用私有目录；界面设置在 WebView 本地存储。
- 安卓发布签名：`%USERPROFILE%\.smartrouter\android-release.jks`（及口令文件），不进仓库。**换签名会导致已安装的手机无法覆盖升级**，请备份。

这些内部名称保留了改名前的 `claudefans`，这样已经装好的服务器和电脑不需要迁移。
