# Linux 用户执行服务

本页面向负责目标 Linux 服务器的管理员。脚本 [execution_service.py](../vps/gateway/execution_service.py) 为每个 SmartRouter 用户准备独立 Linux 账号和执行服务。同一用户的多把 Key 共享 UID、HOME 和用户限额。项目仍按 Key 校验归属，但同一 UID 的命令具备相同的系统文件权限。需要互相隔离的两人应分配两个用户。

当前结果来自隔离的 Linux 进程和[断网虚拟机](SYSTEMD-LAB.md)。已用真实 CLI、私有数据库和本地固定响应检查执行链路。没有在目标服务器创建真实账号或验证模型登录。上线前必须完成下方双用户验收。

## 准备工作

- 使用专用、受管理员控制的 Linux 主机，Python 3.10 及以上、systemd 249 及以上、统一的 [cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html) 和支持 POSIX ACL 的本地文件系统。CPU、内存和 pids 控制器均须可用。
- 若设置磁盘上限，须使用 x86_64 Linux 5.14 及以上。数据分区应为已经启用 `usrquota` 并执行用户配额的 [ext4](https://man7.org/linux/man-pages/man5/ext4.5.html)。脚本通过 [quotactl_fd](https://man7.org/linux/man-pages/man2/quotactl.2.html) 按目录所在文件系统设置和回读 UID 的块硬上限。它不会重新挂载、开启配额、覆盖来源不明的限额或删除旧数据。用量按该文件系统上整个 UID 统计，包含该用户的所有 Key。不要在用户根下另挂磁盘。
- 先安装支持 `worker` 的网关、Node、CloudCLI 和需要的 CLI。网关控制服务固定为 `claudefans-gateway.service`，使用主目录在 `/home` 下的普通工作账号。脚本默认沿用现有 `/opt/safe-code/node/bin/node` 及 `/opt/safe-code/cloudcli/node_modules/@cloudcli-ai/cloudcli/dist-server/server/index.js`，可通过 `--node` 和 `--cloudcli-entry` 显式指定。每个引擎都需要 CloudCLI 的项目元数据。
- CloudCLI 1.37.7 会拒绝系统目录下的工作区，包括 `/var`。项目使用 `/srv/smartrouter/users/<用户 ID>/projects`，`WORKSPACES_ROOT` 指向该目录。不要把工作根改回系统目录。此版本的 Codex 还需要本机 `bwrap` 或官方发行包附带的同版本程序。验证[最小读取权限](https://learn.chatgpt.com/docs/permissions)时，请实际执行一次工作区读写。网关只为安装目录中的 Codex 可执行文件补充只读权限。
- 安装目录、依赖树和脚本由 root 维护。传入 `/usr` 或 `/opt` 下真实的规范绝对路径，禁止软链接、其他账号可写路径及管理用户 HOME 中的安装。程序必须可供普通账号读取，二进制须可执行。检查本机 sudo、polkit、SSH、容器及其他外部授权，确保新账号和公共组没有额外权利。
- 在管理端记录用户的稳定 ID、Linux 账号和 CPU、内存、磁盘三个限额。管理端的用户并发数由控制网关汇总执行，无需写入本机服务。硬资源配置必须与部署参数完全一致，否则网关拒绝派发。

## 建立一个执行身份

以下命令仅供目标服务器的管理员使用。请将示例 ID、执行账号和网关工作账号替换成实际值。先在受信目录核对脚本，再执行计划。默认命令只验证参数并打印完整目标，不探测或修改主机。

```sh
python3 -ISB vps/gateway/execution_service.py \
  --user-id 0123456789abcdef --account sr_alice --gateway-user workspace \
  --cpu-percent 125 --memory-mib 2048 --disk-mib 4096 --tasks-max 512 \
  --codex-bin /opt/safe-code/cloudcli/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex
```

1. 确认计划后由 root 用相同参数加 `--apply`。首次登记必须关闭全部引擎。脚本使用 [useradd](https://manpages.debian.org/bookworm/passwd/useradd.8.en.html) 创建锁定密码、禁止交互登录的系统账号及私有主组，只允许一个附加组 `sr-shared`。已有同名账号、组和未登记的目录或单元都不能直接接管。多次运行同一配置只做核验。
2. 用原参数将 `--apply` 换成 `--verify`，检查账号、组、文件归属、默认 ACL、硬配额、单元来源和 socket。该检查需要 root 读取登记表，不会创建身份、启动服务或连接模型。配置通过不代表引擎可用。
3. 按[独立登录流程](EXECUTION-LOGIN.md)由该用户在管理员监督下完成供应商允许的登录和验证。使用受控的一次性登录流程，确保进程已切换到专属 UID、私有主组和唯一公共附加组，清空管理端环境，使用同一私有 HOME、CODEX_HOME 和临时目录。不可为此开启交互式 shell、复制管理员配置、导入管理员登录凭据或让用户使用控制网关账号。没有合法、可验证的独立登录方式时，该引擎保持关闭。
4. 进入维护窗口，等待请求排空并在管理端停用该用户。使用完整原参数加 `--apply --replace` 及下表中已验证的引擎参数。重复指定 `--verified-engine` 可启用多项。成功后重新核验，验收通过再恢复该用户。

| 引擎 | 经独立验证后追加的参数 |
| --- | --- |
| 原生 Codex | `--verified-engine native`，保留原 `--codex-bin` |
| CloudCLI Codex | `--verified-engine codex`，保留原 `--codex-bin`，需匹配 SDK |
| Claude | `--verified-engine claude --claude-bin /opt/llm/claude` |
| Antigravity | `--verified-engine agy --agy-bin /opt/llm/agy` |

这些 CLI 路径是占位示例。两个 Codex 通道分别授权。不得把管理员订阅或凭据复制给执行用户。受控代调用通道需要供应商许可和单独验收，本脚本不启用任何共享订阅。

## 权限、资源和更新

- `/etc/smartrouter/deployment/registry.json` 只允许 root 读取。它记录 UID、GID、账号、网关身份和已核准的限制。保留此登记表，禁止手工重绑、删除后复用账号或回收 UID。公开的 `workers/<用户 ID>.json` 和 `guards/<用户 ID>.py` 属于 root，权限 0644，不存放凭据。
- `/srv/smartrouter/users/<用户 ID>` 和其下的 `home`、`projects`、`state`、`tmp` 均为 0700。私有目录的[默认 ACL](https://man7.org/linux/man-pages/man5/acl.5.html)不给组和其他账号授予权限。只有 `/srv/smartrouter/shared` 允许公共组只读访问。管理员放入公共资料时须核对实际所有权和模式，尤其是从别处移动来的文件。不要把仅限个别用户访问的 Skill 或秘密放在该目录。
- [systemd socket](https://man7.org/linux/man-pages/man5/systemd.socket.5.html) 由控制账号独占，路径为 `/run/smartrouter/<用户 ID>.sock`，权限 0600，父目录由 root 控制。只有 socket 随系统启用。执行服务按需接收 [fd 3](https://man7.org/linux/man-pages/man3/sd_listen_fds.3.html)。服务清空继承环境，将私有根挂入[受限的文件系统视图](https://man7.org/linux/man-pages/man5/systemd.exec.5.html)，隐藏管理端主目录、其他用户根、控制 socket 和公共临时目录。进程内的 `/tmp` 绑定到该用户的私有 `tmp`，与项目占用同一 UID 的磁盘配额。worker 结束时通过 [KillMode=control-group](https://man7.org/linux/man-pages/man5/systemd.kill.5.html) 停止剩余子进程。
- CPU 百分比以一个逻辑内核为 100%，125 对应最多约 1.25 个核心。内存和磁盘以 MiB 计。线程和进程共用默认 512 的 `TasksMax`，不等同于对话并发。脚本配置 [systemd 资源控制](https://man7.org/linux/man-pages/man5/systemd.resource-control.5.html)，并在 worker 启动前以实际 UID 检查组、路径、ACL、cgroup 文件和磁盘硬配额。前置检查失败会阻止启动。
- 更新使用完整参数加 `--apply --replace`。脚本先停用 socket、停止服务并确认停止，再写入配额和配置。省略的引擎将关闭，省略的旧限制将移除。只修改管理端硬资源值会导致配置不匹配。升级本脚本也要按该流程同步各用户的核验副本。
- 核验失败时维持停用，先用 `systemctl status smartrouter-worker-<用户 ID>.socket smartrouter-worker-<用户 ID>.service` 核查，再排查本机账户、目录权限、配额及 systemd 覆盖文件。配置或配额更新异常时不要绕过检查、手工启动 worker 或退回管理账号。确认现场没有其他 UID 或进程占用后，按已核准的旧完整参数重设并验收。首次创建中断留下的未登记账号或文件须由管理员单独核实，不做自动删除或接管。

## 控制网关和兼容性

网关 0.55.0 开始支持分开部署。控制端和每个执行服务须使用**同一版本、同一份已核对的网关包**。普通安装仍可运行旧 Key。将独立用户和旧 Key 放在同一控制网关时，老工作用户仍有控制网关的权限。只在受信环境保留这条过渡路径。

专用实例可在维护窗口将控制端配置文件的 `executionOnly` 设为 `true` 并移除 `cloudcli` 凭据。此时网关只接收已登记 Linux 账号的用户，不派发旧 Key，不启动共享账户的探测、插话、定时派发和 CloudCLI 查询。旧 Key 和项目记录仍在。先备份、排空运行与计划，停掉原 CloudCLI 中的独立计划。切换配置不会终止外部程序已经接受的任务。旧安装器不能保证兼容，请使用[当前升级流程](GATEWAY-UPGRADE.md)。有旧项目或历史的用户先按[离线迁移手册](MIGRATION.md)核对归属，首次部署时加入 `--preserve-legacy-path`，在迁移结束前保持用户停用和目标空目录。

- 控制端持有 TLS、票据摘要、策略、并发名额和项目归属。HTTPS 与 WSS 经已登记的 Unix socket 代理。控制端丢弃客户端携带的内部身份头，不把 Bearer、浏览器子协议或 Cookie 传给 worker。公网设备和内部连接分别探活。控制连接断开或身份核对失败后，用户服务停止派发并退出。
- 每个服务使用私有 CloudCLI 1.37.7 和 SQLite 数据库。网关在该子进程加载前把约定的监听调用定向到私有 `state/cloud.sock`，保留 CloudCLI 自己的登录、项目、消息和附件逻辑。版本、入口或监听格式不符会停止启动。服务里的 SSH 回连用私有 Unix socket，同一用户多把 Key 仍分别校验主机登记。安装包和依赖升级后要重新验证。
- 用户的 CPU、内存或磁盘上限与本机部署不一致时暂停派发，管理员修正后重新核对。按用户并发横跨所有 Key、引擎和客户端，排队仍受服务器与 Key 的限制。用量由各用户进程按 Key 汇总，上报按日、模型和引擎的计数，不上传会话正文或原始账本。离线、停用或数据不完整时标记缺失，不将零值当作完整用量。轮换 Key 不影响用户限额。手工重置已用额度只改变统计起点。
- 管理端“用户与执行环境”可查看当前执行状态。创建或修改独立用户后，先签发该用户的 Key，再核对服务上线、UID 和引擎。未核准的引擎不可用。收回项目再分配时，旧文件夹绑定、提示词和待发任务失效。保留历史需要同一稳定身份和原工作路径。
- 公共技能由控制端管理，仅将获授权的目录快照发给用户服务。服务按清单复核版本和内容。同一 UID 的完全放行进程可以访问个人配置和本地副本，无法改写控制端清单及其他 UID 的私有数据。不要用公用目录保存秘密。

## 模型登录与验证范围

独立登录操作见[执行用户登录](EXECUTION-LOGIN.md)。SmartRouter 的 Key 只授权访问网关。供应商账号、席位、额度和允许的用途由相应提供方管理。此版本不提供管理员订阅转借、凭据分发或多用户共用个人登录的通道。没有核实许可和隔离条件时，不要启用该引擎。

| 引擎 | 独立运行方式 | 本次验证 | 上线前仍需确认 |
| --- | --- | --- | --- |
| 原生 Codex | 以用户自己的 `CODEX_HOME` 运行 [App Server](https://learn.chatgpt.com/docs/app-server)，按 [Codex 登录说明](https://learn.chatgpt.com/docs/auth)选择个人获准的登录方式 | 原生 CLI 连接固定响应模型，覆盖工具、技能、重连、权限收紧、实际窗口和压缩。另在真实 systemd 中检查工作区与完全放行、配额和超限恢复 | 本人账号与工作区授权、真实上下文和用量。参阅 [OpenAI 账号使用要求](https://help.openai.com/en/articles/10471989-openai-account-sharing-policy) |
| CloudCLI Codex | 私有 CloudCLI + 同用户 SDK 与安装包。兼容引擎需单独核准 | 真实 Linux CLI、SDK、SQLite 和固定响应模型，覆盖窗口、压缩、定时投递、旧线程迁移与重连 | 独立登录、实际模型与计费、所装 SDK 版本和运行中的上下文能力 |
| Claude Code | 私有 CloudCLI 使用管理员指定的 Claude 程序，账号须符合 [Claude Code 登录要求](https://code.claude.com/docs/en/authentication) | 实际 Linux CLI 和 SDK 访问本地固定响应，验证同 UID 两把 Key 的不同自动压缩窗口、工具读取和即时历史。用量查询使用测试数据 | 实际独立登录、适用的组织许可、模型、额度和停止行为 |
| Antigravity | 独立 UID 下的 `agy` 及私有登录材料，见 [CLI 登录](https://antigravity.google/docs/install/) | 模拟 ACP 和策略限制 | 受限系统服务里的凭据存储、登录、额度和实际会话。依赖不可用的共享密钥环时保持关闭 |

CloudCLI 兼容 Codex 通过自己的 `@openai/codex-sdk` 定位 Linux 可执行文件。`--codex-bin` 必须与其实际选择的文件一致，包含平台包里的 `codex-package.json`、`bin/codex` 和配套资源。仅替换 PATH 或指向另一份 `codex.js` 无法通过核验。原生与兼容同时启用时应使用同一文件。

### 网关 0.56.0 的兼容引擎上下文

管理端按引擎和模型管理默认值、上限及授权，详见[工作台手册](CODEX.md)。下面两项能力只在核验通过的独立执行服务中声明。安装器对控制网关的 Node 版本检查不能保证这两项可用。需具备 [Node 同步模块钩子](https://nodejs.org/api/module.html#moduleregisterhooksoptions)，实测 Node 24.11.1。核验常量见 [cloud-context.ts](../apps/gateway/src/cloud-context.ts)。

| 兼容路径 | 已验证的组合 | 行为 |
| --- | --- | --- |
| `codexContext` | CloudCLI 1.37.7、`@openai/codex-sdk` 0.156.1、Codex 0.179.0、Linux x64 | 核对调用模块和 SDK 文件摘要、CLI 平台清单及程序位置。每一轮用新的 SDK 实例传入 [Codex 配置](https://learn.chatgpt.com/docs/config-file/config-reference)中的 `model_context_window` 和 `model_auto_compact_token_limit`。配置和模型实际回报的可用量分开显示 |
| `claudeCompact` | CloudCLI 1.37.7、`@anthropic-ai/claude-agent-sdk` 0.3.358、配套 Linux x64 Claude Code 2.1.358 | 核对调用模块、SDK 和 CLI 文件摘要。只给本轮子进程设置 [`CLAUDE_CODE_AUTO_COMPACT_WINDOW`](https://code.claude.com/docs/en/env-vars)，至少 100,000。作用范围为[自动压缩窗口](https://code.claude.com/docs/en/model-config#set-the-auto-compact-window)，模型的硬窗口保持不可配置 |

用户服务启动时在私有 CloudCLI 进程中核对调用点，所有变更仅在该进程装载模块时生效。客户端不能提交内部配置对象。网关在入队、实际派发、恢复和定时执行前复核模型、策略版本及权限。不同 Key 的请求独立构造参数，不交替重写用户设置文件。共享服务与未核验组合不声明这些能力。实际参数无法落实时拒绝该轮强制配置。升级组件后先检查服务和策略预览，重新执行以下离线验证，再评估线上启用。

## 离线 Linux 复验

[测试入口](../apps/gateway/scripts/linux-execution.py)只用于受控、可丢弃的 x86_64 Linux 开发环境。测试需要 mount、net、ipc、pid 命名空间、用户命名空间、POSIX ACL、tmpfs、Python、OpenSSL、iproute2、util-linux 和受信项目源码。宿主系统不创建账号或启停服务。控制器、用户临时文件、模拟身份、回环模型和一次性证书均位于测试环境。实验中的 fd 3 由监督程序提供，磁盘耗尽用每名用户 128 MiB 的独立 tmpfs 复现。它不能代替实际 systemd、ext4 配额、CPU 和内存的目标机验收。

1. 在项目根准备网关构建。Linux 原生准备脚本需要普通用户的 npm、node-gyp 和 C++ 工具链。首次从官方 npm 源下载固定的主要依赖，使用 `.cf-local/toolchains/sr-linux`。已有环境只运行 `--check`。不要对来历不明的源码、依赖或 tar 包执行下一步。
2. 在受信隔离开发机上，管理员仅为最后一条命名空间命令提供所需权限。所有构建和准备以普通用户执行。WSL 可按本机开发交接的同等方式指定工作目录、临时目录和发行版。

```sh
pnpm --filter @claudefans/gateway build
bash apps/gateway/scripts/prepare-linux-execution.sh
bash apps/gateway/scripts/prepare-linux-execution.sh --check
mkdir -p .cf-local/tmp
sudo env TMPDIR="$PWD/.cf-local/tmp" unshare --mount --net --ipc --pid --fork --propagation private \
  python3 -ISB apps/gateway/scripts/linux-execution.py
```

3. 核对进程退出码为零，最后打印模型请求数、独立数据库与文件属主检查。运行期间无外部网络，工具调用由测试模型固定生成。WSL 实测使用 Node 24.11.1、Codex 0.179.0 Linux x64、CloudCLI 1.37.7 及其 Codex SDK 0.156.1。另核对 Claude Agent SDK 0.3.358 与 Claude Code 2.1.358 的自动压缩记录、独立配置和工具执行。Linux CLI 与数据库为真实程序，远程提供方登录和模型响应未参与本轮。

4. 按[断网虚拟机手册](SYSTEMD-LAB.md)验证两名用户的真实 socket 激活、挂载目录、共享组、CPU 节流、ext4 硬配额、内存超限与重连。旧工作根用清空且只读的 `/home` 加一处私有项目挂载，并屏蔽 `/root` 与 `/run/user`。systemd 249 的 `ProtectHome=tmpfs` 会让父目录权限检查读到 1777。使用 [`TemporaryFileSystem` 和 `BindPaths`](https://man7.org/linux/man-pages/man5/systemd.exec.5.html) 显式指定 0755，普通工作根继续使用 `ProtectHome=yes`。只做 `--verify` 不能代替实际请求。

## 目标 Linux 双用户验收

使用两套独立测试身份和无敏感内容的标记文件，分别验证普通执行和管理员明确授予的完全放行。确认各自项目能读写，不能读取另一用户的私人目录、管理凭据或控制接口。核对服务 UID、组、HOME、临时文件、进程归属、资源耗尽和恢复。验证同一用户名下多把 Key 的并发与用量汇总、旧会话恢复、跨端重连、撤权、关闭用户和重启后的行为。断开控制连接后核查同一 cgroup 没有残留模型进程。记录每个引擎的登录来源、允许的使用范围、验证日期和结果，未验收的能力保持关闭。
