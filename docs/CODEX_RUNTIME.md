# 维护 SmartRouter 的 Codex 运行环境

SmartRouter 3.1.0 的 Windows 客户端继续通过网关访问 VPS。CloudCLI 负责对话和队列，Codex 在 VPS 工作账户下运行。Windows 端无需另外安装 Codex。

## 从 3.0.0 升级

先找一个所有 Key 都空闲的时间段，检查后台任务和即将触发的定时消息。CloudCLI 和网关更新会重启服务。建议先做可恢复的 VPS 快照，单独备份管理端连接资料、网关状态、工作账户的 Codex 数据、CloudCLI 数据库和自定义模型配置。妥善保管这些备份，避免把 Key、登录文件或会话内容放进源码包或诊断记录。安装 Codex 需至少 1.5 GiB 可用磁盘空间。

| 组件 | 本版验证的组合 |
| --- | --- |
| Windows 管理端、客户端 | 3.1.0 |
| 网关 | 0.41.0 |
| CloudCLI | 1.37.7，含本版 `codex-turn.mjs`、`codex-context.mjs` |
| Codex CLI 和 `@openai/codex-sdk` | 均为 0.180.0 |
| CloudCLI 所用 Node.js | 需支持 `module.registerHooks`，已测 22.15.0 和 24.22.1 |

1. 在原 Windows 账户安装新版管理端，选中原服务器。保留工作用户、已有 Key 与项目归属。
2. 核对「部署模块」顶部显示的是原工作用户，无需重跑「更新系统并设置工作用户」。找到「安装 CloudCLI」。已有 1.37.7 时点击「更新组件」，更早的受支持版本点「更新」。同版本轻量更新同时核对 `codex-turn.mjs`、`codex-context.mjs` 和服务启动行，只替换有差异的部分，保留工作账户、数据库、Git 身份和其他服务设置。自定义启动命令、用户不匹配或运行环境不完整时会停止。先核对差异并备份，确需恢复标准单元时才选「完整重装」。这会重建启动配置、补装系统依赖并在需要时更换配套 Node.js。
3. 在「部署模块 → 安装 Codex」选择「更新 Codex」或「安装」，更新 CLI 与 SDK，不重写模型清单。任一组件高于配套版本时会保留现有组合。若 npm 清单另有手动来源或指定更高版本，先核对原清单再决定是否调整。需要获取当前账户可用模型时，再到「维护模块 → Codex 与 GPT 模型」执行「检查并更新 GPT 模型」。此操作可能重启服务并刷新清单。
4. 在「全体网关管理」更新目标网关，确认版本和 Key 的 Codex 权限。安装新版客户端并重新连接，在「设置 → 远程连接」核对自定义上下文与目标模式。仅升级网关无法补上旧 CloudCLI 缺少的能力。旧版系统服务在网关升级时可能迁移 MemoryMax 配置，若有自管内存策略请核对。

## 判断能力与回退

管理端的 `codexAdapterCurrent` 核对两份脚本、服务启动命令与 Node.js 支持情况。服务通过 `node --import .../codex-context.mjs` 启动。适配器只在指定 CloudCLI 入口加载，校验运行模块、认证模块、路由、WebSocket 服务与 SDK 摘要，再按能力传入受限参数。它不改写上游安装包，也不把窗口、速度或目标写入账户的全局配置。

登录后以 `GET /v1/providers` 返回的 `capabilities` 为准。`contextWindow`、`goals` 和 `compact` 分别表示自定义窗口、线程目标与手动压缩。`nativeSteer` 表示网关可以通过 CloudCLI 内的 `codex-turn.mjs` 发起原生 App Server 轮次。版本或摘要不符时相应扩展停用，普通对话保留 SDK 路径。组件更新后应重新连接，显式指定的扩展选项若无法验证，需要清除选项或恢复支持后再发送。

- **仅恢复默认上下文**。在客户端选择对应模型的「恢复默认」。已有服务端目标可在支持的版本上暂停或清除。切回旧客户端前先处理仍在进行的目标和排队消息，避免旧界面无法管理。
- **升级失败**。先查看管理端任务记录。轻量组件更新失败会尝试恢复原适配文件和服务单元。网关健康检查失败时会尝试恢复旧程序、配置与服务单元，重启旧服务。Codex 依赖升级会备份最近三次 npm 清单和锁文件，失败时尝试恢复依赖。该备份不含会话或账户。
- **需要整套回退**。停止新任务，另存升级后新增的数据，再按升级前快照恢复相互匹配的服务、适配文件和依赖。若仅需撤销适配器，在维护窗口恢复先前的 CloudCLI 服务单元，确认启动命令不再引用新文件后重载 systemd 并重启服务。避免直接删除仍被引用的文件、清空工作账户或强制降级较新的数据库。

## 功能边界

- **上下文**按本机连接和所选模型保存，下次发送时只传 `model_context_window` 和 `model_auto_compact_token_limit` 中用户填写的项。两项均为正安全整数，同时填写时阈值不得超过标称窗口的 90%。本版测试模型的标称值 272,000 预留 5% 后报告 258,400。其他模型和账户可能不同。客户端从 Codex 最新 `last_token_usage` 和 `model_context_window` 读取真实数据。增大设置无法突破服务商限制，用量也不会因编辑设置立即改变。见 [Codex 配置参考](https://learn.chatgpt.com/docs/config-file/config-reference)。
- **`/goal`** 在启用持续模式并且模型支持时与 `/persistent` 一样选择持续模式。默认关闭持续模式，使用原生线程目标，正文限 1 至 4,000 个字符，可选正整数 token 预算。网关按 Key 和项目解析底层线程 ID。首次创建先保存暂停目标，确认关联后激活，由 CloudCLI 发起首轮。编辑、暂停、恢复和清除目标仅更新状态。若目标仍在进行中而本轮已结束，用户可手动继续。网关不会自行反复发起付费轮次。
- **`/plan`** 与 `Shift+Tab` 在原生通路发送前设定 `turn/start.collaborationMode`。按原有权限运行，下一次普通发送明确切回 `default`。同一 App Server 进程可通过 `item/tool/requestUserInput` 提问，支持跳过、选择或允许时自填。每次最多 3 题，每题一个回答，最长 4,000 个 UTF-16 代码单元。被标记为敏感的问题不会转发。等待期间会占用当前运行名额，计划中的命令、文件和网络授权请求不会被自动批准。停止或项目移交会中止当前运行。定时消息或兼容模式使用文字提示。计划和新目标需要分开发送。点击计划下方的按钮只填入执行请求，用户检查后另行发送。参见 [App Server 协议](https://learn.chatgpt.com/docs/app-server)。
- **`/compact`** 在用户确认后调用原生压缩，可能产生模型用量。先暂停进行中的目标，等任务和队列空闲，同一对话在 3 分钟内有待发定时消息时无法压缩。网关会等待压缩项与对应轮次均完成。中断或超时后先刷新会话再决定是否重试。详见 [Codex App Server 协议](https://learn.chatgpt.com/docs/app-server)。
- **Fast** 可能消耗更多额度。只在原生通路、受支持的 CLI、已登录的 ChatGPT 或 API Key 账户、模型明确列出 `serviceTiers.id = priority` 且未禁用 `features.fast_mode` 时可选。网关在 `GET /v1/models` 中为对应模型添加 `fast: true`，成功结果最多缓存 30 秒，空结果最多 5 秒。开启后，每次运行前由当轮 App Server 再次校验。实际速度和用量取决于服务商，见 [官方速度说明](https://learn.chatgpt.com/docs/agent-configuration/speed)。
- **切换速度**。在当前对话使用 `/fast` 或速度菜单，开启需确认。只影响之后加入的新轮次。正在运行、已排队及定时消息保持原有设置。手动原生发送使用 `turn/start.serviceTierForTurn`，只有用户启用时传 `priority`，其余明确传 `default`。不会写入全局偏好或改变原有线程默认等级。旧版 SDK 的 `exec resume` 会继承线程历史等级，故该通路不提供切换。对于此前已在其他客户端设为优先的线程，SDK 执行仍受原有等级影响。

### 消息投递

| 方式 | 行为与上限 |
| --- | --- |
| 手动发送、排队、编辑重发 | 网关 WebSocket 整条消息上限为 16 MiB，包含选项和附件引用。实际可用长度仍受所选模型、项目说明和服务端限制。 |
| 运行中补充 | 原生通路使用 `turn/steer`，校验 Key、会话和当前轮次，纯文本最多 20,000 个 UTF-16 代码单元。附带文件、计划、目标或超长内容时完整排到下一轮。 |
| 兼容模式补充 | 无原生通路时，通过 Codex 的 `PostToolUse` 或 `Stop` 钩子接收。编码后的单条内容上限为 8,000 字节，超过时转入下一轮。兼容钩子由网关登记到工作账户的 Codex 钩子配置，仅用于补充消息。 |
| 定时消息 | CloudCLI 在 VPS 上调度，最多提前 365 天，含自动附加的项目说明在内最多 100,000 个 UTF-16 代码单元。仅普通文本，可带模型、推理强度和窗口选项，使用工作区写入权限，不新建目标，也不携带 Fast 或完全访问授权。 |

原生补充若确认已送达，记录在该轮中。若轮次已明确结束，由在线客户端作为下一条消息处理。若回执丢失或状态不明，不自动重发。请先刷新会话检查，避免重复执行。

## MCP 状态与授权

`/mcp` 仅在用户主动查询时读取 VPS 工作账户的全局 MCP 状态。查询会连接服务，可能启动已配置的本地进程并执行协议初始化与 `tools/list`。网关不调用工具、不读取资源、不发起登录、不改配置。仅向已启用 Codex、已登录且 CLI 为 0.180.0 的授权 Key 宣告 `capabilities.mcpStatus`。

- 服务器只登记一把 Key 时默认可查。多把 Key 时默认关闭，已撤销但尚未删除的记录仍计入总数。
- 管理员可在原网关配置的顶层加入 `mcpServersByKey`，保存并重启网关。此项一旦存在，仅名单中的 Key 能查询列出的服务，空对象表示全部关闭。下面的占位符需换成管理端显示的公开 Key ID，切勿写入 Key 秘密值。服务器名使用英文字母、数字、连字符和下划线。名单按名称逐个查询，不拉起未授权的服务。
- 该名单只约束状态查询。拥有同一工作账户的终端权限可能直接访问该账户的配置，需要强隔离时请使用独立的运行环境。

```json
{
  "mcpServersByKey": {
    "EXAMPLE_KEY_ID": ["tickets", "wiki"]
  }
}
```

`GET /v1/codex/mcp` 仅返回名称、认证状态、工具名和数量。一次最多 16 个服务，每个展示最多 64 个工具。名称被过滤或列表超限时返回 `truncated: true`。全网关同时只运行一次查询，超时为 15 秒，App Server 输出上限为 2 MiB。

## 不消耗模型用量的验收

在项目根目录使用 Python 3.11+、上表中的 Node.js 和已安装项目依赖的 pnpm。以下测试不需要真实 Key、登录或 VPS。

```powershell
python -I -B tools/test_codex_models.py
python -I -B tools/test_codex_context.py
python -I -B tools/test_gateway_upgrade.py
pnpm --filter @claudefans/core test
pnpm --filter @claudefans/gateway typecheck
pnpm --filter @claudefans/gateway test
```

第一项模拟部署与版本选择。第二项从 npm 获取两个固定摘要的发行包，加载真实 CloudCLI 模块和 SDK，在启动 CLI 的边界模拟子进程，验证参数、并发隔离及版本不符时停用。已备有 `cloudcli-1.37.7.tgz`、`codex-sdk-0.180.0.tgz` 时可加 `--offline <两个文件所在目录>`。第三项模拟网关升级与回退。核心包测试核对管理端脚本上传，网关测试使用本机测试服务和模拟 App Server。

如需验证真实 CLI，准备可信的 0.180.0 原生可执行文件，将下方示例路径换成它的位置。不要传 npm 启动脚本。

```powershell
$binary = (Resolve-Path '.\tools-local\codex.exe').Path
python -I -B tools/test_codex_loopback.py --codex $binary --check-speed --check-turn --check-mcp
```

脚本不下载 CLI。它使用项目 `.cf-build/tmp` 下独立的临时工作目录和 Codex 账户目录，固定向 `127.0.0.1` 的模拟 Responses 服务发送请求，退出时清理临时数据。前三次本地请求验证目标暂停、编辑、恢复、清除，窗口依次为 121,600、258,400、182,400，最后一次同时核对压缩完成事件与记录。可选的 `--check-speed` 追加七次本地请求，复验旧版 SDK 路径的速度继承限制。`--check-turn` 另用十次本地请求验证 App Server 单轮速度不会覆盖线程偏好，以及七档推理强度均按原值进入 Codex 的会话记录。`--check-mcp` 增加两个临时模拟 MCP 进程的校验，只启动其中被指定的服务，不产生模型请求。合成用量仅用于验证协议，无法验证实际账户额度、服务商上限或线上性能。

### 从 CloudCLI 到桌面的联调

还可以用同一可执行文件运行下面两项独立测试。它们使用真实 CloudCLI 提供方模块、App Server 和桌面历史合并代码，以本机模拟服务替代外部模型和数据库。每次分别检查原生记录、CloudCLI 历史与桌面重读，验证两条补充消息保留顺序且各出现一次。同时检查流式正文、公开摘要、恢复默认窗口、中断、目标、错误返回与每轮唯一完成事件。原生计划测试覆盖选择答案、重连后自填、历史回读、恢复默认模式、立即停止、查模型时停止、编辑前取消和待答期间停止。

```powershell
python -I -B tools/test_codex_turn.py --codex $binary
python -I -B tools/test_codex_turn.py --codex $binary --official-launcher
```

第一项只模拟已登录账户的 `account/read` 响应来检验 Fast，实际请求仍使用无认证的本机服务。第二项通过原版 `@openai/codex` npm 启动脚本调用指定的原生文件，不模拟登录，验证未登录时会拒绝 Fast。若加 `--offline <发行包目录>`，第二项还需在目录中放入 `codex-0.180.0.tgz`。脚本优先创建临时硬链接，跨磁盘时可能需要额外的文件副本。
