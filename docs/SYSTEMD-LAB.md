# 在断网虚拟机验收 Linux 执行服务

用[启动器](../apps/gateway/scripts/systemd-vm.py)启动一次性 QEMU/KVM 虚拟机，实际执行仓库中的 [部署脚本](../vps/gateway/execution_service.py)、控制网关和两个用户服务。先运行[独立进程测试](EXECUTION-SERVICE.md)检查迁移、路由、模型与会话，再用本实验检查真正的 systemd、cgroup v2 和 ext4 配额。

## 隔离范围

- 仅使用受信的项目、构建产物、依赖和发行版包。用可访问 `/dev/kvm` 的普通构建用户运行，启动器拒绝以 root 运行。宿主使用 Ubuntu 22.04 x86_64、Python 3.10、systemd 用户态程序、OpenSSL、GNU tar、BusyBox 静态版、e2fsprogs 及带 seccomp 的 QEMU。预留 4 GiB 客体内存、两个虚拟 CPU 和约 1 GiB 临时盘空间，另留宿主运行与依赖空间。
- [直接引导 Linux](https://www.qemu.org/docs/master/system/linuxboot.html)。启动器只收集列出的工具及其系统库、Python 标准库、指定测试脚本和当前网关包，合成新的账号、配置和根文件系统。QEMU 不挂载宿主目录，不透传设备或登录资料。两张只读工具盘分别提供 CloudCLI 和 Codex，第三张盘是由 [mke2fs](https://man7.org/linux/man-pages/man8/mke2fs.8.html) 新建的 512 MiB ext4 普通文件镜像。运行产物置于 `.cf-local/tmp/sr-vm-*`，进程正常结束或报告异常时删除。
- 按 [QEMU 选项](https://www.qemu.org/docs/master/system/invocation.html)禁用默认设备、网卡和监视器，启用进程沙箱。客体只保留回环接口，现场生成证书和一次性 Key。HTTPS、WSS、CLI、Unix socket、数据库、UID 和资源上限均由真实进程执行。模型由[本地响应器](../apps/gateway/scripts/linux-execution.cjs)提供，**不使用供应商登录、正式项目、真实控制服务或付费请求**。
- 仅运行宿主入口 `systemd-vm.py`。[客体部署](../apps/gateway/scripts/systemd-guest.py)和[工具探针](../apps/gateway/scripts/systemd-probe.py)严禁在宿主单独运行。后者在确认测试机标识、UID、专用 cgroup 和硬上限后，故意让 A 的进程达到内存上限。

## 准备一次

1. 在仓库根完成 `pnpm build:gateway`，按[执行服务手册](EXECUTION-SERVICE.md)准备 `.cf-local/toolchains/sr-linux`，再运行 `bash apps/gateway/scripts/prepare-linux-execution.sh --check`。构建和下载在实验开始前完成。
2. 推荐用发行版的 `qemu-system-x86`、`qemu-system-data` 和 `seabios`。已在项目本地解包同版 QEMU 的主机，可将 `qemu-system-x86_64`、匹配的 BIOS、启动 ROM 和所需运行库放在下面的 `sr-system-test`。存在该文件时只为这个进程设置本地固件和库路径。
3. 在新的准备目录用 Ubuntu 已验证的软件源下载同版通用内核和模块。以下是实测版本，若该修订号已下架，选择可取得的同系列版本并重验。已有目录不覆盖，只需核对文件。以下命令在仓库根的 Bash 子 shell 中执行，五个输入均从软件包提取，不向宿主安装内核或模块。

```bash
(
set -euo pipefail
kernel=5.15.0-217-generic
mkdir .cf-local/toolchains/sr-system-test
cd .cf-local/toolchains/sr-system-test
apt download busybox-static "linux-image-$kernel" "linux-modules-$kernel" "linux-modules-extra-$kernel"
modules="./lib/modules/$kernel/kernel"
extract() {
    dpkg-deb --fsys-tarfile "$1" | tar -xf - -O "$2" > "$3"
    test -s "$3"
}
extract busybox-static_*.deb ./bin/busybox busybox
extract linux-image-"$kernel"_*.deb "./boot/vmlinuz-$kernel" "vmlinuz-$kernel"
extract linux-modules-"$kernel"_*.deb "$modules/drivers/block/virtio_blk.ko" virtio_blk.ko
for name in quota_tree quota_v2; do
    extract linux-modules-extra-"$kernel"_*.deb "$modules/fs/quota/$name.ko" "$name.ko"
done
)
```

运行前确认只有一个 `vmlinuz-*-generic`，三个 `.ko` 来自同一内核，`busybox` 是静态可执行文件。XING 使用经 Ubuntu 包索引摘要核对的本地缓存，实测上述提取操作的五份输出均与试验输入逐字节相同。

## 执行和判定

```bash
python3 -ISB apps/gateway/scripts/systemd-vm.py --check
python3 -ISB apps/gateway/scripts/systemd-vm.py
```

`--check` 只核对文件、权限和 QEMU 启动条件。完整测试需看到 `SR_VM_ALL_PASSED`，且宿主退出码为 0。320 秒超时、内核中止、断言失败或只看到服务开始监听都算失败。

| 步骤 | 实际断言 |
| --- | --- |
| 登记和启动 | 首次部署、幂等复验，控制账号实际连接两个 socket，未带内部身份时返回 403。此步触发 `ExecStartPre`，可发现只检查 socket 无法识别的服务启动失败 |
| 标准和旧路径 | A 使用私有工作根，B 使用 `--preserve-legacy-path`。核对实际进程属主、项目根、私有临时目录、公共组继承、只读标记和禁止访问的控制端及其他用户路径。两人分别以工作区写入和完全放行执行真实工具 |
| 资源 | 读取 [cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html) 的 `cpu.max`、`memory.max`、`memory.swap.max`、`pids.max`。A/B 为 50% 和 125% CPU，各 512 MiB、零交换和 160 个任务。A 持续计算后节流计数增加。96 MiB 用户硬配额下请求 97 MiB 分配返回 `EDQUOT`，随后可写小文件 |
| 恢复 | [会话场景](../apps/gateway/scripts/systemd-test.cjs)先保留 B 的连接，再让 A 超限。检查 `oom_kill` 增加、A 旧进程退出、B 原进程和原连接继续工作、A 重新激活后能再次调用工具。此次 A 的 `oom-kill` 日志符合预期 |

基准环境为 QEMU 6.2、Linux 5.15.0-217、systemd 249.11、Node 24.11.1、CloudCLI 1.37.7、Codex 0.179.0。最小系统不提供自动挂载，可能有 `autofs4` 模块别名提示。只验证服务依赖的固定挂载。本脚本未测试宿主真实部署策略、对公网的路由、服务商订阅或第三方登录。目标机仍须按[双用户验收](EXECUTION-SERVICE.md)复核。
