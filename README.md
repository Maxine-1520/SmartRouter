# SmartRouter · Windows 上的 Codex 工作区

用 Windows 桌面客户端和自有 VPS 协作编程。对话和 Codex 运行在服务器上。本机项目的终端、文件和 Git 操作在 Windows 上运行。

这个分支基于 [SmartRouter](https://github.com/Maxine-1520/SmartRouter) 开发，交互参考 [ChatGPT 桌面应用的 Codex 工作区](https://learn.chatgpt.com/docs/features) 和 [Windows 快捷键](https://learn.chatgpt.com/docs/reference/commands)。它只支持 Codex，由用户自行部署。界面为独立实现，保留 SmartRouter 名称。

![新建对话](docs/screenshots/home.png)

## 从 3.0 升级到 3.1

1. 等所有 Key 的任务结束，检查即将触发的定时消息，备份网关状态和 VPS 配置。下列更新会重启服务。
2. 在同一 Windows 账户下安装 **SmartRouter Manager 3.1.0**，选中原服务器。核对「部署模块」顶部的工作用户，无需重跑「更新系统并设置工作用户」。在「安装 CloudCLI」点「更新」或「更新组件」。即使已经是 1.37.7，也请检查是否缺少组件。仅在确实需要重建服务配置时使用「完整重装」。
3. 在「安装 Codex」一行检查是否需要安装或更新 Codex 与 SDK。此处更新保留现有模型清单。当前验证组合为 **CloudCLI 1.37.7、Codex CLI 和 SDK 0.180.0**。使用运行 CloudCLI 的工作账户执行 `codex login status`，如未登录请执行 `codex login`，无桌面环境且账户支持时也可使用 `codex login --device-auth`。在「维护模块 → Codex 与 GPT 模型」按需刷新模型清单。
4. 在「全体网关管理」更新网关至 **0.41.0**。已经是这一版且服务正常时无需点「重新安装」。核对 Key 权限、工作用户和项目归属。退出旧客户端，安装 **SmartRouter Client 3.1.0**。已保存的 `cf2.` Key 可继续使用。若是旧 `cf1.` Key，请从原管理端重新复制同一把 Key，在客户端左下角「账户和设置 → 管理连接」更新。请勿将凭证放进对话或命令历史。
5. 在「设置 → 远程连接」检查服务能力，打开项目，核对目录和授权。按 `Ctrl+J` 试用 Windows 终端，按 `Ctrl+Shift+G` 查看 Git 变更。

构建或安装客户端不会升级 VPS。文件树、编辑和项目权限可在 Windows 独立使用。原生补充、目标、上下文和速度设置依赖服务器组件和账户支持。保留用户安装的较新版本，未经验证的组合可能只能使用基础对话。具体检查及回退见 [Codex 运行环境](docs/CODEX_RUNTIME.md)。

## 快速开始

准备一台具有公网 IP 的 Ubuntu VPS、可用的 root 或免密 sudo 管理账户、一台 Windows 10/11 x64 电脑和自己的 Codex 登录方式。Git 工作区需要本机安装 Git 并能在 PATH 中找到它。

1. 打开管理端，添加 VPS，核对 SSH 主机指纹。在「部署模块」设置工作用户，安装 CloudCLI 和 Codex。远程桌面、Chrome 和中文输入法按需选装。ARM64 部署不会选择仅支持 x86_64 的 Chrome 步骤。
2. 用 VPS 工作账户登录 Codex 并更新可用模型，步骤与上面的升级说明相同。
3. 放行公网 TCP 80 和 443。在「全体网关管理」选择这台服务器，安装网关。它通过 80 端口完成证书验证，在 443 提供 HTTPS 和 WSS。运行后签发一把启用了 Codex 的 Key。
4. 在客户端添加这把 Key。需要让 VPS 访问电脑时，按提示配置本机远程控制，安装 OpenSSH 组件可能需要管理员确认。同一把 Key 同时只能连接一台电脑。
5. 按 `Ctrl+O` 选择本机项目，或打开项目菜单创建远程项目。也可以按 `Ctrl+Alt+O` 开始独立对话，第一次发送时才在 VPS 上创建独立工作目录。

本地生成的安装包没有代码签名证书。安装前请确认来源，使用 PowerShell 的 `Get-FileHash -Algorithm SHA256` 比对交付目录中的 `SHA256SUMS.txt`。

## 日常使用

| 操作 | Windows 快捷键或入口 |
| --- | --- |
| 命令菜单、设置、快捷键列表 | `Ctrl+K`、`Ctrl+,`、`Ctrl+/` |
| 折叠侧栏、前进和后退 | `Ctrl+B`、`Ctrl+]`、`Ctrl+[` |
| 新建对话、打开侧边对话 | `Ctrl+N`、`Ctrl+Alt+S` |
| 在当前文件或对话中查找、复制对话链接 | `Ctrl+F`、`Ctrl+Alt+L` |
| 置顶、改名、归档 | `Ctrl+Alt+P`、`Ctrl+Alt+R`、`Ctrl+Shift+A` |
| 文件树、找文件、跳到某行 | `Ctrl+Shift+E`、`Ctrl+P`、`Ctrl+L` |
| 变更审查、切换工作区布局 | `Ctrl+Shift+G`、`Ctrl+Shift+B` |
| 终端、本机网页预览 | `Ctrl+J`、`Ctrl+T` |
| 选择模型、调整推理强度 | `Alt+M`、`Ctrl+Shift+M` |
| 上一个、下一个文件标签 | `Ctrl+PageUp`、`Ctrl+PageDown` |
| 编辑时保存当前文件、退出编辑 | `Ctrl+S`、`Esc` |
| 插入命令、文件和技能 | 输入 `/`、`@` 或 `$`，再用方向键和回车选择 |

- **对话**支持流式回复、历史分页、Markdown、公式、附件、工具活动、编辑重发和分支。可对选中的文字继续提问。主对话与侧边对话各自保留草稿。
- **本机工作区**在用户信任目录后提供文件浏览、编辑、终端、Git 变更和提交记录。可以逐行添加评论、按文件或按差异块暂存和取消暂存、提交、对比分支、创建工作树和手动推送。推送需要确认。创建 PR 会前往对应的 GitHub 页面，由用户完成。
- **Skills** 列出 VPS 上 Codex 发现的技能。可以切换项目、从本机导入 SKILL.md 草稿、另存已有技能、创建 `.agents/skills/<名称>/SKILL.md`、查看源码、启停允许修改的技能，或插入到输入框继续编辑。项目技能保存在远程项目中。导入只读取名称、描述和正文，其余配置及配套脚本需要另行处理。
- **活动和定时任务**显示执行中或排队的对话，支持给已有对话安排一次发送。定时发送可能中断当时正在运行的任务。检查老版本已保存的完全访问任务，必要时取消后重建。
- **设置**可调主题、字体、输入与后续消息行为、通知和远程连接，还能查看 Codex 限额及从日志计算的用量估值。

![深色对话](docs/screenshots/chat-dark.png)

## 运行中的对话

- **当轮补充与下一轮排队**　输入时点击「补充」继续当前任务，或点「排队」等本轮结束再单独发送。默认 `Enter` 补充，`Ctrl+Enter` 排队，`Shift+Enter` 换行。「设置 → 常规 → 工作时发送消息」可交换默认行为。队列可以编辑、删除、排序和暂停。含附件、目标或超出当前通道上限的消息请排队。
- **任务目标**　默认在支持目标的连接中输入 `/goal` 并填写目标。可以查看状态和用量，编辑预算、暂停、继续或清除。目标仍有效而本轮已结束时，点「继续」再运行。如果已在设置中开启持续模式，且当前模型支持它，`/goal` 和 `/persistent` 都会选择持续模式。需要管理线程目标时先在常规设置中关闭持续模式。
- **计划**　按 `Shift+Tab` 或输入 `/plan` 后描述需求。在支持原生运行的连接上，Codex 可以在同一轮提出选择题或让你填写答案。计划生成后，点击「将执行请求填入输入框」，检查文字再发送。计划与创建目标请分开发送。
- **推理与速度**　`Ctrl+Shift+M` 打开推理滑杆。选择「设置 → 常规 → 持续模式」后，支持该选项的模型会显示 ∞。`/fast` 和闪电按钮限支持快速模式的模型，开启需确认，可能消耗更多额度。已入队的消息保留原选择。
- **上下文**　点击右下角圆环，输入 `/context`，或到「设置 → 模型与上下文」。按连接和模型分别填写标称窗口和自动压缩阈值，留空使用默认值。两项都填时阈值不能超过标称窗口的 90%。在本版测试环境里，标称 272,000 对应 258,400 个可用 token。更改从下次新任务生效，圆环仍以服务器最近一次回报为准。增大配置不能突破模型或服务上限。`/compact` 会先询问，再请求压缩，可能产生模型用量。
- **状态**　`/status` 查看会话与额度。`/mcp` 可主动查询获准的 MCP 服务器和工具列表，查询可能启动已配置的进程，不会调用工具。

![运行时补充和排队](docs/screenshots/follow-ups.png)

## Windows 工作区

- 调整项目或已置顶对话的位置时，可直接拖动，也可聚焦目标后按 Alt+Shift+方向键上下移动。Ctrl+Z 和 Ctrl+Y 撤销和重做侧栏更改。文本框仍使用原生文字撤销。
- 打开文件时保留左侧目录。拖动分隔线调整宽度，收起后可用文件树按钮恢复。单击文件打开独立标签，切换时保留原标签和阅读位置。支持在文件中搜索、查看 Markdown 和静态 HTML 预览。
- 点击铅笔即可在当前标签内编辑。焦点在文件区内时，按 Ctrl+F 搜索和替换，Ctrl+L 跳转到指定行或行列（如 `31:5`），Ctrl+S 保存，Esc 先关闭查找，再退出编辑，如有未保存修改会询问是否放弃。多个标签分别保留未保存内容、光标位置和撤销记录。切到 Git 或暂时收起面板也可继续编辑。打开多个文件后，Ctrl+Alt+W 保留当前文件，Ctrl+Shift+T 恢复刚关闭的标签。
- 文件草稿仅保留在本次连接的内存中。留意标签上的圆点。Git 和 Codex 读取的是已经写入磁盘的内容。断开连接、重启、升级前请先保存文件。若磁盘内容被外部更改，保存会报告冲突。可先点击「复制编辑内容」保留草稿，退出编辑后重新打开文件核对。
- 编辑器支持 1 MiB 以内且换行符统一的 UTF-8 普通文件。按块暂存适用于可完整核对的普通 UTF-8 文本，文件和差异均须在 256 KiB 以内，支持中文、含空格的路径和 Windows CRLF。混合换行、缺失末尾换行、改名或无法核对的内容使用整文件操作。
- 网页调试时先在本机终端启动应用，再按 Ctrl+T 输入本机地址。Ctrl+Shift+. 进入评论模式。选点和填写说明后，点「添加到主对话草稿」。标注只带本机网址、坐标、视口和评论，查询参数和片段会被剔除。预览仅允许同源资源，依赖外网或其他端口的页面可能需要系统浏览器。
- 关闭窗口前，若有未保存编辑、对话草稿、待发消息、终端或运行中的任务，客户端会提示确认。需要保留工作进度时可从左下角菜单最小化到托盘。

![文件树与多标签文件](docs/screenshots/file-tree.png)

![文件树与内联编辑](docs/screenshots/file-editor.png)

![按差异块审查](docs/screenshots/review.png)

## 执行位置与权限

| 位置 | 能力与边界 |
| --- | --- |
| Windows 客户端 | 文件、Git、内置终端都以当前 Windows 账户运行。核对路径后再信任本机工作区。终端命令能访问账户有权限的其他位置。 |
| 仅在 VPS 工作区运行 | 默认沙箱限制命令联网。适合讨论或直接处理远程目录，通常无法通过 SSH 操作 Windows。 |
| 允许完全访问 | 在 VPS 上关闭 Codex 沙箱。远程控制已就绪时，可通过 SSH 使用 Windows 账户，操作范围可能超出绑定文件夹。只给可信任务开启。 |
| 网关 | 依 Key 检查项目、对话和附件归属。多个 Key 共用同一个 Linux 工作账户，无法提供操作系统级的相互隔离。 |

同一台电脑、同一网关和 Key 下，已绑定本机目录的项目**首次发送选一次权限**。切换对话或重启后沿用，其他项目独立选择。重新绑定、撤销或完全访问目录身份改变时需重新确认。可从输入框权限菜单切换，或在「设置 → 常规 → 此项目的访问权限」重置。撤销完全访问后，需要它的待发消息会暂停。降低或重置权限不影响正在运行的任务。若要撤回本轮权限，请先停止本轮。新建的定时发送和未赶上本轮的自动补发使用工作区权限。

服务器远程控制复用已建立的 WSS 连接，本机 SSH 服务只监听回环地址。关闭客户端可能会停止该 Key 上的任务，可从账户菜单最小化到托盘。附件由 CloudCLI 保存，经网关上传的附件约三天后自动清理。

## 范围和限制

- 桌面界面面向 Windows。此次保留手机端兼容入口，未重做安卓安装包。
- 使用自己的 VPS、CloudCLI 和 Codex 账户。模型和可用功能由服务器、上游版本和账户决定。不会接入官方桌面应用的私人历史、商店或云端服务。旧的其他引擎记录在新版中隐藏，服务器上的独立软件和数据保留。
- 旧环境或定时消息的计划模式通过文字指令引导，不提供交互提问。计划模式沿用原有的项目权限。本地浏览器仅预览回环地址，听写使用 Windows 的 `Win+H`。侧边草稿和客户端本地排队状态随进程退出清空。任务安排支持单次发送。
- CloudCLI 是外部依赖，升级后请先验证 API 兼容性。订阅限额由服务器读取，费用是根据日志和价格表的估算。
- 本项目不提供模型账户或订阅。请使用本人账户并遵守相关服务条款。请勿分享 Key、服务器密码和登录凭据。

## 从源码构建

在 Windows 上使用 Node.js 22.15 或更高版本和 pnpm 10。打包客户端时会校验 Win32-OpenSSH 压缩包。管理端构建会先生成网页资源和网关。打包命令生成 Windows x64 NSIS 安装包。

```powershell
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build:client
pnpm build:manager
node apps/client/scripts/desktop-smoke.mjs
node apps/client/scripts/desktop-smoke.mjs --refinements
node apps/client/scripts/desktop-smoke.mjs --manager
node apps/client/scripts/conversation-smoke.mjs
node apps/client/scripts/workspace-smoke.mjs --reuse-renderer
node apps/client/scripts/workspace-smoke.mjs --reuse-renderer --scale=2
node apps/client/scripts/test-conversation.cjs
node apps/client/scripts/test-browser-preview.cjs
pnpm dist:client
pnpm dist:manager
```

可以用 `node tools/make-icons.cjs` 从矢量图形重新生成桌面图标。输出目录为 `apps/client/release` 和 `apps/manager/release`。安装包构建后可加 `--packaged` 运行两个桌面测试。工作区脚本加 `--packaged-pty` 验证打包的本机终端。桌面测试使用临时用户目录和模拟网关。工作区测试加 `--scale=2` 只运行 200% 缩放专项，覆盖 196 个文件改动、中文输入、长路径和标签切换，也可用 `1.25`、`1.5` 或 `1.75`。真实网关联调会创建独立对话并消耗模型额度，只有显式提供 `CF_TICKET_FILE` 才会运行，切勿使用生产 Key 跑自动化。

见 [架构与存储](docs/ARCHITECTURE.md)、[版本记录](CHANGELOG.md)、[发布流程](docs/RELEASING.md) 和 [安全反馈](SECURITY.md)。

## 许可和来源

SmartRouter 采用 [GNU AGPL-3.0](LICENSE)，Copyright (C) 2026 云居一号。项目源自 [Safe Code](https://github.com/Muchuaner/safe-code)，保留其 MIT 声明。第三方组件见 [NOTICE.md](NOTICE.md)。本项目独立于 OpenAI 和 CloudCLI，ChatGPT 和 Codex 是 OpenAI 的商标。
