# Linux 用户执行服务

本页面向负责目标 Linux 服务器的管理员。脚本 [execution_service.py](../vps/gateway/execution_service.py) 为每个 SmartRouter 用户准备独立 Linux 账号和执行服务。同一用户的多把 Key 共享 UID、HOME 和用户限额。项目仍按 Key 校验归属，但同一 UID 的命令具备相同的系统文件权限。需要互相隔离的两人应分配两个用户。

当前结果来自临时目录里的离线测试。没有在目标服务器创建真实账号或验证模型登录。上线前必须完成下方双用户验收。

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
  --cpu-percent 125 --memory-mib 2048 --disk-mib 4096 --tasks-max 512
```

1. 确认计划后由 root 用相同参数加 `--apply`。首次登记必须关闭全部引擎。脚本使用 [useradd](https://manpages.debian.org/bookworm/passwd/useradd.8.en.html) 创建锁定密码、禁止交互登录的系统账号及私有主组，只允许一个附加组 `sr-shared`。已有同名账号、组和未登记的目录或单元都不能直接接管。多次运行同一配置只做核验。
2. 用原参数将 `--apply` 换成 `--verify`，检查账号、组、文件归属、默认 ACL、硬配额、单元来源和 socket。该检查需要 root 读取登记表，不会创建身份、启动服务或连接模型。配置通过不代表引擎可用。
3. 由该用户在管理员监督下完成供应商允许的独立登录和验证。使用受控的一次性登录流程，确保进程已切换到专属 UID、私有主组和唯一公共附加组，清空管理端环境，使用同一私有 HOME、CODEX_HOME 和临时目录。不可为此开启交互式 shell、复制管理员配置、导入管理员登录凭据或让用户使用控制网关账号。没有合法、可验证的独立登录方式时，该引擎保持关闭。
4. 进入维护窗口，等待请求排空并在管理端停用该用户。使用完整原参数加 `--apply --replace` 及下表中已验证的引擎参数。重复指定 `--verified-engine` 可启用多项。成功后重新核验，验收通过再恢复该用户。

| 引擎 | 经独立验证后追加的参数 |
| --- | --- |
| 原生 Codex | `--verified-engine native --codex-bin /opt/llm/codex.js` |
| CloudCLI Codex | `--verified-engine codex --codex-bin /opt/llm/codex.js` |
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

## 目标 Linux 双用户验收

使用两套独立测试身份和无敏感内容的标记文件，分别验证普通执行和管理员明确授予的完全放行。确认各自项目能读写，不能读取另一用户的私人目录、管理凭据或控制接口。核对服务 UID、组、HOME、临时文件、进程归属、资源耗尽和恢复。验证同一用户名下多把 Key 的并发与用量汇总、旧会话恢复、跨端重连、撤权、关闭用户和重启后的行为。断开控制连接后核查同一 cgroup 没有残留模型进程。记录每个引擎的登录来源、允许的使用范围、验证日期和结果，未验收的能力保持关闭。
