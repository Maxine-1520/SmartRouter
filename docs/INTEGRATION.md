# SmartRouter 研究工作台集成计划

从 main 的 `a4726fb` 建立 `feat/workbench-integration`。三个阶段分别提交，按顺序验收。保持 CloudCLI 兼容会话、独立原生线程、Claude、Codex、Antigravity、VS Code、研究版 Android 和现有 Key 策略。线上部署和签名发布需单独安排。

## 第一阶段 · 同步上游 2.9

合并 yunjuyihao/SmartRouter 的 `eb1b17a`。验证弱网重连、压缩、排队与资源保护、长历史、跨端同步和手机切换 Key。重点检查历史过滤与自定义提示词、原生会话与撤权、兼容聊天及已有安装升级。

已合入。开发版 2.9.1、网关 0.49.0、研究 APK 版本代码 26。取消及恢复排队的草稿同时核对 Key 与会话。弱网测试服务使用匹配的握手身份，网关测试显式设置 Codex 并发，长历史图片沿用按 Key 分隔的缓存名。

通过 `pnpm typecheck`。Vitest 客户端 57、扩展 11、core 28、网关 148 项通过，在线 live 用例跳过。Ubuntu WSL 用 `python3 -IB` 分别运行 `tools/test_claude_usage.py` 和 `tools/test_ssh_guard.py`，5 和 8 项通过。未修改线上服务。

## 第二阶段 · Windows 桌面工作区

从 [PR #1](https://github.com/Maxine-1520/SmartRouter/pull/1) 的 `8012d4e` 选择性移植文件树、多标签编辑器、Git、终端、Skills 和本地网页预览。保留多服务网关。用户确认本机目录后方可使用本机工具。测试目录范围、文件并发编辑、Git 操作、终端生命周期、技能来源与预览隔离，并检查手机布局。

第一阶段提交 `ec63fee`。本阶段保留原有网关和会话层。工作区菜单位于 Windows 对话顶部，Ctrl+Shift+E 打开文件，Ctrl+P 查找文件，Ctrl+Shift+G 查看差异，Ctrl+J 切换终端。编辑器先核验磁盘版本，草稿存在内存中。终端以当前账户运行，可以访问项目外文件。网页预览使用独立临时浏览器会话，选点评论先进入草稿。手机构建不引入这些本机工具。

Codex 项目技能通过管理端 Key 策略授权，默认关闭。服务端仅列出当前 Key 托管项目内由 Codex 发现的技能。新建时写入 VPS 项目的 `.agents/skills/<名称>/SKILL.md`。导入不复制脚本。切换启用状态会调用 Codex 的配置写入接口。启用限制读取的 Key 不开放此功能。

通过 6 个工作区类型检查、客户端 138 项、网关 149 项，在线用例跳过。通过网页与桌面客户端构建。构建后运行 `pnpm --filter @claudefans/client test:workbench` 复核真实预加载、文件读写与中文保存，运行 `pnpm --filter @claudefans/client test:preview` 检查 Electron 预览、导航边界、下载限制、窄屏及选点。Git、终端和模拟技能测试只使用临时项目。

## 第三阶段 · Codex 运行控制

复用现有 App Server，按模型管理窗口和压缩阈值，提供推理强度、可编辑的后续消息队列及持续执行入口。验证参数实际传递、目标预算、暂停与停止、重连和 Key 切换，确保旧会话仍可用。

## 验收与回退

每阶段执行受影响工作区的类型检查和离线测试，最终构建并复核所有工作区。使用模拟服务和本地模型，禁止使用生产凭据。记录实际通过、跳过和需要实机验证的项目。回退时从最后一个已验收节点新建分支。若已部署，先停任务并备份状态，再恢复匹配的管理端、网关及客户端。
