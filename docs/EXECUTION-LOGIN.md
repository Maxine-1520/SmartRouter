# 执行用户独立登录

本页供目标 Linux 服务器的管理员与账号持有人共同使用。只登录该执行用户自己的订阅。不要借用管理员浏览器会话、API Key、登录文件或密钥环。一个 UID 下的多把 Key 共用该 UID 的登录环境，只有互相信任且获准使用该订阅的人才可共用。无法确认供应商授权范围时，保持引擎关闭。

## 先准备独立账号

1. 按[部署手册](EXECUTION-SERVICE.md)建立独立 UID。初次部署不传 `--verified-engine`，但须登记待登录 CLI 的可信路径。程序及目录由 root 维护，不能由执行用户写入。登录入口只接受名为 `codex`、`claude`、`agy` 的 Linux 原生 ELF 可执行文件。不会跟随软链接、调用脚本启动器或从 PATH 查找 CLI。
2. 对于现有部署，先排空请求、在管理端停用用户。旧登记表缺少 Node 路径或任务上限，或者服务器尚未安装本版核验脚本时，须用当前部署脚本和完整参数加 `--apply --replace` 更新。检查配置、UID、目录权限和单元来源，确认没有同 UID 的其他进程或登录会话。请事先审核用户目录中的 CLI 设置和扩展。
3. 在维护窗口关闭该用户的任务派发。仅使用独占、受信、无录制的终端。终端画面或滚动记录可能含短时登录信息，不在共享投屏、工单、聊天、日志或 shell 参数里传递授权码。账号持有人只在自己的受信浏览器确认授权，不向管理员提供密码、长期令牌或登录缓存。

## 执行单次操作

以下 ID 和账号均为示例。在项目根目录运行计划，无需访问服务或凭据。

```sh
python3 -ISB vps/gateway/execution_service.py auth \
  --user-id 0123456789abcdef --account sr_alice --gateway-user workspace \
  --engine native --action login
```

只有在管理端已停用用户后，管理员才能使用相同命令加 `--run-auth`。此参数同时确认已完成停用。脚本核对本机登记表、服务配置和实际账号，停掉该用户的服务与 socket，并确认 socket 已禁用、文件已移除。管理端停用步骤由管理员负责，脚本只核验本机派发入口已关闭。

使用 `--action status --run-auth` 单独检查登录状态。状态检查不显示 CLI 的原始输出、邮箱或账号详情。退出失败也可能表示进程隔离、CLI 版本或系统配置不匹配，应排查后重试。不要用令牌或完整 CLI 会话绕过单次动作。

| 引擎 | 登录动作 | 状态动作 | 使用条件 |
| --- | --- | --- | --- |
| `native` | `codex login --device-auth` | `codex login status` | [Codex 无浏览器登录](https://developers.openai.com/codex/auth/)需要账号或组织已允许设备码。只在账号持有人自己的浏览器确认。 |
| `codex` | `codex login --device-auth` | `codex login status` | 与原生 Codex 使用相同的私有 CODEX_HOME，两个引擎分别授权。[状态命令](https://developers.openai.com/codex/cli/reference/)仅说明存在登录状态。 |
| `claude` | `claude auth login` | `claude auth status --text` | 按 [Claude Code 认证说明](https://code.claude.com/docs/en/authentication)在浏览器完成确认。如所装版本要求进入完整会话执行 [`/login`](https://code.claude.com/docs/en/cli-reference)，此入口不支持，保持关闭。 |
| `agy` | `agy login --no-browser` | `agy login --status` | 按 [Antigravity 登录说明](https://antigravity.google/docs/install/)在自己的浏览器完成确认，必要时只在 CLI 提示中输入短时授权码。如版本缺少[独立命令](https://antigravity.google/docs/cli/reference/)，或依赖本环境不可用的私有密钥环，保持关闭。 |

CloudCLI Codex 在 x86_64 上可将部署参数 `--codex-bin` 设为 `/opt/safe-code/cloudcli/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex`。实际位置以 CloudCLI 的 SDK 依赖为准。初次登记只检查安装路径、权限和程序可访问性。执行独立登录或状态检查，以及使用 `--verified-engine codex` 部署时，脚本会检查 SDK 路径和 ELF 文件头。文件头不能证明来源，请先核实发行包。worker 还会核对 SDK 解析出的程序与登记程序为同一文件。仅部署原生 Codex 可用其他可信的独立 `codex`，常规运行支持的 JavaScript 启动器不能用于此登录流程。

## 完成后

- 脚本使用 [systemd-run](https://man7.org/linux/man-pages/man1/systemd-run.1.html) 创建限时十分钟的临时服务。与执行服务共享隔离设置和限额，重新核验 UID、组、目录、cgroup 与磁盘硬配额。登录使用独立伪终端，禁止重定向，关闭初始输入回显。进程只接收固定环境，不继承管理员密钥、代理套接字和历史文件。CLI 自行保存的登录缓存、配置或诊断日志仍须按私密材料保护。
- 不论登录或状态检查是否成功，脚本都不会自动授予引擎权限、启用用户或恢复派发。意外断线时，先确认 `smartrouter-login-<用户 ID>.service` 已停止，再继续维护。
- 状态成功只表示该 CLI 报告已登录。管理员应独立确认账号归属、订阅许可、重新启动后的登录可用性和用户隔离。按完整部署参数加入通过验收的 `--verified-engine`，执行 `--apply --replace` 后再用 `--verify` 核对。仅在允许的测试范围内恢复该用户并验证执行，未通过的通道保持关闭。
- 当前离线测试只验证了参数、命令、隔离配置、停服与失败处理。真实供应商登录和目标 Linux 双 UID 验收仍需在获授权的环境中完成。
