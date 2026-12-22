# SmartRouter 的 Codex 会话工具

原补丁基于 2.4.0 的 `993d766`，已迁移至 SmartRouter 2.5.0 的 `3f82120`。本分支网关为 0.40.0。本文描述本地改进分支，不代表上游已经发布。验证环境为 CloudCLI 1.37.7、Codex CLI 与 TypeScript SDK 0.179.0。

## 使用

在 Codex 对话中，点模型旁的“全权限”或“工作区”。桌面、Android 和 iPhone 网页版共用这套界面。模型、推理强度和权限显示的是本机下次发送的设置，已有任务不会因此切换。仅支持下面列出的完整指令，首尾空格不影响识别。

| 入口 | 实际动作 | 限制 |
| --- | --- | --- |
| `/status` | 看本机已选模型、推理强度、权限、对话状态和可用的上下文数据 | 本地面板，不代替官方终端的完整状态页 |
| `/goal`、`/goal status` | 读取当前 Codex 线程的目标、状态、用量及预算，手动刷新 | 不创建新一轮，不会为了查询而恢复或启动任务 |
| `/fork` | 打开确认界面，确认后复制已保存的对话并打开新分支 | 原对话须已保存且空闲。分支共用同一个项目目录 |
| 工作区写入 | CloudCLI 的 `acceptEdits`，请求 `workspace-write` 和 `never` | 不提供交互审批，联网、SSH 和写入其他目录可能受限 |
| 完全放行 | 沿用原客户端默认值 `bypassPermissions`，请求 `danger-full-access` 和 `never` | 进程可使用 Linux 工作账号的权限，限可信环境 |

带描述的 `/goal 目标`、`/goal pause`、`/plan`、`/review`、`/compact` 等仍由聊天处理。请求模型建立目标后，可单独发 `/goal` 核实结果。目标为 active 表示保存的目标状态，不能单独证明一个进程仍在运行。桌面端退出、睡眠或长时间失联时，仍可能按原策略停止工作。

分叉不复制项目文件、客户端草稿、排队中的消息、定时任务或网关独立保存的插话日志。文件并行编辑需要另行准备 Git worktree 等隔离目录。新线程的 Goal 以单独查询结果为准。原附件仍按原保留期处理。

## 实现与边界

1. 客户端 `ChatView` 构造 `chat.send`，经 HTTPS/WSS 网关校验 Key、项目、会话、附件和并发。普通文本可能会追加工作目录或服务器提示。斜杠开头会跳过追加提示。
2. [CloudCLI 运行适配器](https://github.com/siteboon/claudecodeui/blob/v1.37.7/server/modules/providers/list/codex/codex-runtime.provider.ts) 用应用会话 ID 查原生线程，调用 SDK 的 `startThread` 或 `resumeThread`、`runStreamed`。SDK 0.179.0 以 `codex exec --experimental-json` 启动，续聊加 `resume`。事件经 CloudCLI 统一格式后回传。插话沿用网关的 PostToolUse、Stop 钩子与转下一轮机制。
3. 新增的 `GET /v1/sessions/:id/codex/goal` 通过 CloudCLI 的 `provider-id` 取得原生 ID。短时 App Server 用 `thread/read` 核对 ID 和工作目录，再读 `thread/goal/get`。没有原生线程、原生线程没有目标、查询失败分别展示。只允许读取目标所需的字段，无自动轮询。
4. 新增的 `POST /v1/sessions/:id/codex/fork` 接受空对象，通过 [CloudCLI 的分叉适配器](https://github.com/siteboon/claudecodeui/blob/v1.37.7/server/modules/providers/list/codex/codex-fork.provider.ts) 调 `thread/fork`，由 CloudCLI 维护新会话及 ID 映射。请求超时时先检查对话列表，避免重复创建。
5. 两个接口只接受归属当前 Key 的 Codex 应用会话。客户端不能指定原生线程、工作目录或任意 RPC 方法。单网关同一会话一次只做一个此类操作，合计最多两个。网关会检查运行和排队状态，分叉期间拦截从网关再发起的聊天。其他进程或定时任务仍可能独立启动，分叉以 CloudCLI 当时保存的历史为准。

客户端的权限选择不构成服务端强制策略。不同 Key 默认共用一个 Linux 工作用户。若需在多人环境中限制权限，须在网关按 Key 强制上限，覆盖普通发送、立即发送、插话回退与定时任务，并分开工作账户或容器。

## 安装和验收

需要同一份源码构建的网关和客户端。先在独立测试实例升级网关，再更新桌面和安卓客户端。iPhone 网页资源嵌在网关内。旧网关没有目标和分叉接口。安装、升级和回滚按仓库的 [构建说明](../README.md) 与 [发布说明](RELEASING.md) 进行，更新前保留旧版本并等正在运行的任务结束。此补丁不需要改动 CloudCLI 数据库结构。

建议验收以下流程。

- 第一轮保存前查询目标，确认显示尚未创建线程。第一轮结束后再查，确认未设置目标与查询失败有不同提示。
- 发送一条带目标的普通请求，再用 `/goal` 查实际状态。查询期间确认未开始新一轮，运行中点击查询也不会发送停止信号。
- 空闲时确认分叉，在分支回复一条新消息，回到原对话检查历史未改。换另一把 Key 确认读不到这两个会话。
- 在同一对话里切换权限并新发一轮，确认该轮采用新设置，已有任务不变。用手机窄屏检查长目标、关闭面板、草稿保护及分叉按钮。

## 后续接近官方客户端的路线

若需要真正的运行中引导、交互式权限确认或原生计划模式，建议将 Codex 新对话逐步切到长期运行的 [Codex App Server](https://learn.chatgpt.com/docs/app-server)，保留当前 CloudCLI 入口读取旧会话。每个线程同一时间只交给一种执行后端管理。

| 步骤 | 接口或功能 | 验收条件 |
| --- | --- | --- |
| 1 | 线程与轮次映射、`turn/start`、`turn/interrupt`、事件日志 | 断线补发不重复执行，跨设备能正确显示进度、失败和完成 |
| 2 | `turn/steer`、审批、结构化提问、`thread/goal/set` 和 `thread/goal/clear` | 只允许所属 Key 响应，过期的轮次或审批无法误操作，暂停和预算可验证 |
| 3 | `thread/compact/start`、`review/start`、计划、变更和子代理面板 | 等待真实完成事件，正确处理取消、失败及断线重连 |
| 4 | 按需添加差异审阅、工作树、终端和浏览器集成 | 明确操作的是 VPS 还是本机，显示目录与权限并控制磁盘用量 |

不要把 App Server 的原始 RPC 端口对公网或所有 Key 开放。官方桌面内置浏览器、系统级交互、部分云端插件和账号权益还需要对应宿主和授权；协议接通不保证功能完全相同。

## 原补丁在 2.4.0 上的验证范围

- 全部五个工作区包完成类型检查。网关 102 项、客户端 32 项、核心库 26 项通过。需要真实 Key 的在线测试未执行。
- 使用临时 HOME、独立 Codex 目录和空白数据库，调用本机 CloudCLI 提供方、SDK、Codex CLI 与 App Server。模型端使用本地固定响应。三轮先后采用工作区写入、完全放行、工作区写入。核对了权限记录、无目标时的返回、分支的六条历史和分支独立续聊。非空目标的字段及中文分块用模拟 RPC 测试。
- 编译了 Electron 主进程、预加载与渲染层、两套移动网页资源和网关。浏览器用模拟客户端接口验证了 1160、390 和 320 像素宽度的界面。未在真实手机或 Windows 安装包上运行，未部署到线上。
