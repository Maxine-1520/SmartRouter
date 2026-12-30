# SmartRouter 架构

管理端负责部署和 Key 管理。Windows 客户端、手机端与 VS Code 共用网关。原有会话继续交给 CloudCLI。开启原生 Codex 后，网关也能独立管理新的 Codex 线程。

协议、目录和上线检查见[研究工作台手册](CODEX.md)。下图展示共享执行路径。在独立模式中，控制网关按已认证的用户将请求交给专属执行服务，CloudCLI 和 CLI 均在该用户下运行。

```
电脑 / 手机 / VS Code ──HTTPS/WSS :443（Key）──> 网关 ──HTTP/WebSocket──> CloudCLI ──> Claude / Codex
                                                  ├──stdio──> Codex App Server（原生线程）
                                                  └──本地进程──> Antigravity
   ▲                                  │
   └── 本机远程控制（服务器上的 ssh 经网关、走客户端那条 WSS 主连接，回连到客户端电脑上的 sshd） ─┘
Let's Encrypt ──http-01 :80──> 网关（为公网 IP 签发 6 天证书，自动续期）
管理端 ──SSH──> 服务器（部署、维护、网关管理、监控）
```

## 技术栈

| 层 | 选择 |
| --- | --- |
| 桌面应用 | Electron 39 + TypeScript + React 19 + antd 6，electron-vite 构建，electron-builder 打 NSIS 安装包 |
| VS Code | TypeScript 与 esbuild，扩展宿主处理凭证、网络与只读文档，Webview 显示会话 |
| SSH | `ssh2`（纯 JS） |
| 网关 | Node 22 + TypeScript，esbuild 打成单个 `.mjs`，由管理端经 SSH 安装为 systemd 服务 |
| 服务器端脚本 | Python 3（Ubuntu 自带），部署端、探测脚本、插话钩子 |
| 工程 | pnpm workspace，vitest |

## 目录

```
apps/manager     管理端
apps/client      客户端（含本机远程控制安装脚本、smarttree 移植的渲染与复制组件 src/renderer/src/rich）
apps/mobile      手机客户端：web/ 复用 apps/client 的界面代码；android/ 是安卓原生外壳（Java + OkHttp）；webapp/ 是 iPhone 网页版入口（由网关提供）
apps/vscode      VS Code 插件，复用桌面连接层和聊天状态处理
apps/gateway     网关
packages/core    SSH 连接守护、网络探测、远端命令、监控、部署任务、IP 与模型上下文策略
vps/agent        部署端（agent.py、network.py）
vps/probes       只读探测脚本（资源、Claude 额度与重置时间、会话信息、工作账户）
vps/gateway      安装与探测、Linux 服务部署、独立登录、离线迁移与插话钩子
tools/           Python 离线测试、图标生成
```

## 用户、Key 和执行身份

```text
设备 ── HTTPS / WSS ── 控制网关 ── 对应用户的 Unix socket ── 独立 Linux UID
                       │                                    ├── 私有 CloudCLI 与 SQLite
管理端 ── SSH 管理通道 ─┘                                    ├── Codex App Server / ACP
                                                            └── HOME、工作根、临时目录和账本
```

- `userId` 关联一位用户及可选 Linux 账号。稳定 Key ID 决定归属，当前凭据摘要派生的 `authId` 用于认证。轮换凭据保留项目、个人技能和用户限额，旧凭据失效。项目转移另行确认。多把 Key 共享 UID 时，进程拥有相同的系统文件权限。
- [控制端](../apps/gateway/src/execution-control.ts)按用户核实服务身份和版本，保留外部认证与调度权。服务由 systemd socket 激活。[执行端](../apps/gateway/src/execution-worker.ts)接收当前用户所需的权限、引擎和资源配置，校验本地身份并在自己的工作根处理请求。控制通道中断时停止派发，禁止回退到管理账号。`executionOnly` 模式关闭旧共享执行路径。需要保留历史目录时按[迁移手册](MIGRATION.md)逐用户切换。
- 公共技能由管理员发布，个人技能归用户，项目技能随项目审批。列表、源码、启停和实际执行都要通过来源检查。同名技能必须明确来源。每个 Linux 用户有独立模型登录，公共组只获得明确授权的资源。[执行服务手册](EXECUTION-SERVICE.md)说明服务、资源限制和不同引擎的验证范围。

## Codex 执行路径

- 兼容会话延续 CloudCLI 的应用会话与原生线程映射，`codex-sessions.ts` 处理当前 Key 的 Goal 查询、控制和空闲分叉。若 CloudCLI 另行索引了同一原生线程，`project-sessions.ts` 校正可见总数、页偏移和边界。遇到上游列表变化时重新核实，搜索和直接读取同样检查原生线程身份。
- 原生对话使用 `cx-` 应用 ID。`native-codex.ts` 持有活动轮次，`codex-channel.ts` 管理 stdio，`native-access.ts` 核对权限，`native-approvals.ts` 处理一次性请求。`native-history.ts` 单独保存用户可见记录。插话由 `turn/steer` 定向送达，停止由 `turn/interrupt` 处理。
- `ownership.ts` 检查当前项目与会话归属。`session-policy.ts` 限制发送参数。`project-files.ts` 提供单目录浏览和小型 UTF-8 文本读取。`nativeOnly` 连接不订阅 CloudCLI 聊天，保留项目索引和模型等公共依赖。可再选 `restrictReads` 让 `native-access.ts` 请求和检查独立命名权限配置，只为命令开放当前工作区及必要系统读取。没有确认时停止。
- VS Code 使用独立的伴随连接，不登记 SSH 主机。退出 VS Code 和手机断线一样，服务端运行可能继续。下文的插话钩子、定时消息和 Claude 进程停止兜底只描述兼容路径。

## 上下文、历史和文件

- [上下文策略](../packages/core/src/context-policy.ts)按服务器、引擎、模型、Key 和实际执行能力计算有效范围。客户端只发送显式覆盖项，网关校验默认值、权限与策略版本。Codex 原生和已验证的私有兼容模式可按轮设置上下文和压缩阈值。私有 Claude 只支持自动压缩窗口，Antigravity 只控制压缩阈值。无法落实的强制配置会阻止请求。Goal 的累计预算独立计算。
- 桌面和手机将[会话状态](../apps/client/src/shared/chat-sessions.ts)与视图分开。按连接、项目和会话保存历史、事件位置、草稿与阅读锚点。后台继续接收消息，暂停自动发送后续队列。正式结果落盘较迟时有限次刷新最新页，切换身份、清空或新一轮开始后丢弃过期响应。大历史以 `hasMore` 为准，避免用暂估总数截断翻页。
- 原生和 Antigravity 以[增量索引](../apps/gateway/src/jsonl-history.ts)读取 JSONL。Claude 遇到 CloudCLI 索引滞后时，可在已核对归属的会话下读取最新记录。历史读取结束时复核权限。索引与成果接口可以[分别停用](GATEWAY-UPGRADE.md)。
- [成果接口](../apps/gateway/src/artifacts.ts)在现有 HTTPS 上解析文件引用、发放短期 ID 并再次校验下载或预览。核对当前认证、项目、会话、文件版本和动作，流式传输。跨项目额外要求同一把 Key、单独授权和用户确认。桌面主进程管理保存与打开，网页由浏览器接收，Android 使用系统保存和分享。已完成的本机副本无法远程撤回。

## 可靠性设计

### SSH 连接守护（`packages/core/src/ssh/supervisor.ts`）

- 每台服务器一条长期连接：`connecting → ready ⇄ reconnecting`；退避 1s 起翻倍、30s 封顶并加抖动；睡眠唤醒、解锁、网络恢复时立即重试。
- keepalive 10s × 3 识别半开连接；认证失败、指纹未知或变化进入 `blocked`，不自动重试。
- 每个命令有总时限；只读命令断线后在时限内重放，有副作用的不重放；同一连接最多 6 个通道。

### 部署与维护

部署步骤在 VPS 上以后台任务运行，管理端按偏移量轮询日志，断线重连后从原偏移继续；上传文件校验 SHA-256。
出入口 IP 变更是事务：先准备，再应用并在 120 秒内用新入口重新 SSH 验证，验证不过自动回滚。

### 网关

- **Key**（0.18.0 起 `cf2.` 开头）：`base64url(JSON {u: https://IP, k: 秘密, n: 名称})`，不再携带证书。秘密只在管理端本地生成，网关只存摘要，签发按摘要幂等。旧的 `cf1.` Key（带自签名证书）在网关升级后由管理端"复制 Key"自动转成 `cf2.`（秘密不变，项目与对话保留），客户端见到 `cf1.` 会提示重新复制。
- **证书**（`apps/gateway/src/acme.ts`、`cert.ts`，0.18.0 起）：网关自己实现了最小的 ACME 客户端（只用 Node 自带的库，CSR 直接按 DER 拼出），向 Let's Encrypt 为公网 IP 申请 `shortlived` 档的 6 天证书；验证用 http-01，由网关的 80 端口应答。证书在剩余有效期不到一半时续期（约每 3 天），失败每 20 分钟重试，新证书用 `setSecureContext` 热加载；首次启动先监听 80，申请到证书才监听 443。文件在状态目录的 `acme/` 下。不提供邮箱。电脑与安卓客户端只信任打包在应用里的四张 ISRG 根证书（X1、X2、YE、YR），由 TLS 库核对证书里的 IP；iPhone 上 Safari 按系统信任校验。网关以普通用户运行，systemd 用 `AmbientCapabilities=CAP_NET_BIND_SERVICE` 授予绑定 80/443 的权限。
- **对外表现**：没带 Key 的请求（包括 WebSocket 升级）一律得到普通的 404 页面，不暴露接口、错误代码或产品名称；带了格式正确但无效的 Key 才回 401（客户端据此提示"Key 无效或已撤销"）。80 端口除证书验证外一律 301 到 https。没有公开的健康检查接口，安装器经管理通道（本机 Unix 套接字）检查。
- **本机远程控制的数据流**（`tunnel.ts`，0.18.0 起）：服务器上的 ssh 连网关在回环地址为每把 Key 监听的端口，网关通知该 Key 的电脑客户端（`cf_tunnel_open`），客户端连本机 sshd 后回 `cf.tunnel.ready`；之后两端数据经客户端已有的那条 WSS 主连接以二进制帧传输（前 16 字节是数据流编号），关闭用 `cf_tunnel_close` / `cf.tunnel.close`；主连接积压超过 4 MB 时暂停读取。ssh 配置开启连接复用（ControlMaster），一次任务里的命令共用一条 SSH 连接。
- **隔离**：每把 Key 只看得到自己的项目与对话；附件只能引用本 Key 上传的文件；内容搜索交给 CloudCLI 的全文搜索后按 Key 过滤。
- **项目目录**：新项目放在 `<workRoot>/<keyId>/<名称里的英文数字>-<随机 6 位>`，显示名另存在 CloudCLI。同名项目各有各的目录；目录名只含字母数字，避免 Claude Code 把纯中文名都编码成一串 `-`、让不同项目共用同一份对话目录和记忆。共享执行模式按 Key 逻辑隔离。分用户部署时工作根位于对应 UID 的私有目录。
- **附件**：存在 CloudCLI 的 `~/.cloudcli/assets`，归属记录在网关的 `uploads.json`（重启不丢）。经网关上传的附件三天后自动删除。附件以原文件交给 Claude（CloudCLI 在消息里列出文件路径），由它自己读取或写脚本处理；网关不做格式转换。
- **并发与排队**：整机并发（默认 4）、每 Key 并发（默认 1）、排队上限（默认 12），共享模式每 4 秒按 CloudCLI 的运行列表校正，网页端或定时消息发起的运行也计入。独立执行服务另向控制端申请名额，同一用户的所有 Key 和引擎合计受用户上限约束。
- **断线**：未确认消息留在发件箱。重连先核对凭据和权限，按消息 ID 去重。确认撤权后清除旧身份的订阅和待发内容。一般网络中断保留待确认状态。
- **本机说明和绑定版本**。创建项目可以只指定名称。在允许本机回连的桌面兼容会话中，发送前需先绑定 Windows 目录。网关按 Key 和项目记录单调递增的版本。更改和解除使用 `PUT` 和 `DELETE /v1/projects/{projectId}/folder`，提交 `expectedRevision`。旧客户端只能首次选择。更换后，下次符合条件的普通消息重新附加回连说明。斜杠命令不附加。原生会话始终使用 VPS 工作目录。
- **会话切换**。桌面与手机在应用层共享会话缓存模型，使用 `chat.subscribe` 和 `chat.unsubscribe`。网关 0.50 起可通过 `cf_hello.streamResume` 识别撤订和轮次续传。原生和 Antigravity 按 `runId` 加 `seq` 补发，旧上游无法核实轮次时按消息 ID 对齐最新历史。原生与 Antigravity 的 JSONL 分页索引驻留内存。

### 安卓客户端

界面在 WebView 里运行，与电脑客户端是同一套 React 代码（`platform: 'mobile'` 时侧栏变成抽屉、不显示本机远程控制、不要求绑定文件夹）。
网络不走 WebView：HTTPS 与 WebSocket 由原生层（OkHttp）发出，只信任打包在应用里的 Let's Encrypt 根证书（`res/raw/letsencrypt_roots.pem`）并核对 IP，
不依赖手机系统证书库收录了哪些根证书；Key 用 Android Keystore 的不可导出密钥加密保存。页面从应用内的 `https://app.smartrouter.local` 提供，是安全上下文。
手机连接带 `client=mobile`：网关不要求绑定文件夹、不附本机远程控制说明，掉线也不触发"离线停止"。

### iPhone 网页版（`apps/mobile/webapp`）

与安卓版同一套界面，`vite build --mode webapp` 打包时把 `web/src` 里的 `./native` 换成 `native-browser.ts`：HTTPS 用 `fetch`（Key 放在 Authorization 头），
WebSocket 不能加请求头，Key 放在子协议里（`smartrouter`、`key.<秘密>`，网关选中 `smartrouter`），Key 存在 localStorage。
打包产物 `dist-webapp` 由 `apps/gateway/scripts/embed-web.mjs` gzip 后嵌入网关（KaTeX 只保留 woff2 字体），网关在 `/` 提供页面（严格的 CSP，只允许连回本站），不需要 Key。
网关证书由 Let's Encrypt 签发，iPhone 不用安装任何证书（0.18.0 以前要安装的描述文件和根证书下载已去掉）。
Safari 里打开时先显示安装指引（`webapp/src/Setup.tsx`）；从主屏幕打开（standalone）直接进入界面。主屏幕网页 App 与 Safari 的存储互相独立，所以 Key 要在主屏幕 App 里粘贴。

### 服务器硬盘提醒

无论电脑还是手机，网关都会在每个对话中提醒 Claude 不建议在 VPS 上长期存放大文件（电脑：成果建议保存到本机项目目录；手机：成果可以写进回复）。语气只是建议，并说明用户发来的附件三天后自动清理、不要手动删除。

同一段说明里还会告诉 Claude：回复是在图形客户端里渲染的，不是终端，可以放心用 Markdown 和 LaTeX 公式（`$...$`、`$$...$$`、`\(...\)`、`\[...\]`）。Claude Code 的系统提示说输出显示在命令行里，不说明的话它很少写公式。说明文字改动时提高 `chat.ts` 里的 `GUIDANCE_VERSION`，已有会话的下一条消息会重新附上一次。

### 客户端掉线时停止任务

- 客户端退出、电脑睡眠、Windows 关机前，主动请网关停止这把 Key 的全部任务，并丢弃未送出的消息；唤醒后只重新连上，不自动继续。
- 来不及通知的（断电、进程被杀、先断了网）：网关每 15 秒心跳，客户端全部掉线 45 秒仍未回来，网关停止这把 Key 的任务。短暂断线在 45 秒内回来不受影响。
- 只对电脑客户端生效：手机没有本机远程控制，断线后任务继续。

### 停止兜底（`apps/gateway/src/stopguard.ts`）

点了停止但 CloudCLI 没停（这一轮已结束而后台任务还在跑、`interrupt()` 失败、指令丢失）时：
5 秒、15 秒复查运行列表，还在就重发停止并逐个停止后台任务；30 秒按 Claude Code 自己的会话登记（`~/.claude/sessions/<pid>.json`，核对进程启动时间）找到这个会话的进程发 SIGINT，40 秒 SIGTERM；50 秒仍未停则告诉客户端失败。
只动这一个会话的进程；在服务器终端里直接运行的 Claude 不杀。这个会话开始新的一轮时复查作废。

### 插话（`apps/gateway/src/interject.ts`、`vps/gateway/interject_hook.py`）

CloudCLI 在运行中拒绝新消息，插话借助 Claude Code 的钩子送达：网关把每条插话写成收件箱里的一个文件，
`PostToolUse` 钩子在下一次工具调用后、`Stop` 钩子在 Claude 准备结束这一轮时认领它（改名后读取再删除，不会重复送达），
分别以 `additionalContext` 和 `block + reason` 交给 Claude。网关启动时把钩子登记到工作用户的 `~/.claude/settings.json`（幂等，保留用户原有设置；没有插话时钩子几十毫秒内返回）。
这一轮在送达前结束的，收回并由客户端用该会话上次的选项作为下一条消息发出；用户点了停止的作废。送达记录保存在网关状态目录，客户端据此在历史里显示。

### 定时消息

从网关 0.51 起，新建的兼容会话定时计划按 Key 保存到网关状态目录的 `scheduled/`。到期时重新核对会话、项目归属、权限、目录版本和并发名额，按有效选项和项目模板生成消息。计划在派发前写入发送中状态。网关中断且无法确定是否发出时，重启后保留失败记录，不自动重发。用户需检查会话后再决定是否重新安排。变更以 `scheduled_messages_changed` 通知同一 Key 的各端。

升级前已交给 CloudCLI 的计划继续由原服务执行，可以查看和取消。旧计划里可能保留原目录说明，更换或解除绑定前必须处理相关计划。回退网关前也要先处理新队列，避免遗漏任务。

### 额度

以下为共享执行的查询流程。独立模式的用户用量按用户和 Key 汇总。控制端不代用共享账号探测，用户服务是否能查询供应商额度取决于该账号的引擎和登录状态。

Claude 5 小时与本周额度由服务器上的 Claude Code `/usage` 读取（含重置时间）。`/usage` 会先显示上次缓存的数值并在后台刷新，所以查询脚本等刷新结束后再打开一次读取新数值；5 小时额度的重置时间若在 5 小时以后，说明是旧窗口，丢弃。1.6（网关 0.20.0）起**不再定时查询**：每次查询都要在服务器上启动一次 Claude Code，而且它会留下一条对话记录，CloudCLI 会把它当成一个项目（以前定时查询留下了几百个空项目）。现在只在管理端点"刷新 Claude 额度"时查一次：管理端经管理通道请网关查（`vps/gateway/gateway_quota.py`），网关在固定目录 `<状态目录>/usage-probe` 里运行查询脚本，查完约 3 秒后经 CloudCLI 的 `DELETE /api/projects/:id?force=true` 删掉这个项目（数据库记录与对话记录一并删除）。网关缓存最近一次结果，推送给所有在线客户端，客户端连上时也先推一次；客户端只读缓存，不会触发查询。管理端每 10 秒读网关状态时一并带回缓存，别处刷新过的数值会自动同步过来。没有网关的服务器，管理端直接运行查询脚本（临时目录）。查询失败时保留上次的数值但标记为过期；越过重置时间而还没拿到新数值时先按满额显示。管理通道另有 `quota.cleanupLegacy`，清理以前定时查询留下的 `/tmp/safe-code-usage-*` 项目。

## 数据位置

- 独立执行服务的 `/srv/smartrouter/users/<用户 ID>/` 下包含 `home`、`state`、`projects` 和 `tmp`。控制端的登记表和各服务清单位于 `/etc/smartrouter/`。下列涉及 HOME、工作根和用户状态的位置按实际执行身份区分。
- 网关状态目录的 `native-codex/sessions.json` 和 `native-codex/cx-*.jsonl` 保存原生会话索引及可见历史。Codex 保留自身线程记录。VS Code 的连接 Key 由扩展宿主使用 SecretStorage 保管。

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
