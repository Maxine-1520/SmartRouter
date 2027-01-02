# 分批迁移旧项目与会话

适用于标准 Linux 部署。使用本版 [0.58.0 网关](GATEWAY-UPGRADE.md)、[独立执行服务](EXECUTION-SERVICE.md)、CloudCLI 1.37.7 和 Python 3.10 以上版本。由管理员在维护窗口运行[离线迁移工具](../vps/gateway/migrate_workbench.py)。先在不含生产凭据的测试副本演练。工具不联网，不启动服务，不创建账号，不登录模型，不删除原数据。

**每批只切换一个用户。** 一位用户的相关 Key 在同一批处理。未选中用户的归属和旧文件保留。在独立控制模式下，尚未映射的 Key 暂不可用。迁移工具不支持在旧共享服务运行的同时向新服务同步增量。请据此安排停机和通知。

## 维护前

1. 从管理端登记用户和稳定 Key ID。轮换 Key 后仍使用原项目归属的 `id`，不要使用新凭据的 `authId`。一把 Key 不能指向多位用户，已有应用层用户应沿用原 ID，并纳入其所有 Key。手动复核项目、私人 Skill、提示词和历史里的敏感信息。用户能看到自己收到的项目文件和对话原文。若曾把其他人的私有材料写入其中，先处置这些材料，再决定能否迁移。
2. 隔离入口，停止新派发和外部自动化，排空运行、后台和排队任务。取消或等候旧 CloudCLI 和网关的定时消息，核实派发结果不明的记录，保留需要的附件。停用目标用户。核对即将切走的账号没有交互会话和残留进程。用独立管理员会话维护，不能在网关工作账号的登录终端中执行。
3. 对原服务做**独立完整备份**。包括对应版本的管理端、各客户端、网关、Node、CloudCLI 和 CLI，服务单元、配置、部署登记表、证书、网关状态、用户及工作目录、项目、历史、UID/GID、模式、ACL、扩展属性和数据库。使用离线一致副本或 [SQLite 在线备份接口](https://www.sqlite.org/backup.html)。新建隔离副本试恢复并核对摘要。备份只能进入受保护的管理员存储。迁移工具只保存本次所需的文件，不能代替完整备份。
4. 预计空间时同时计入原件、root 的逐批备份、用户目标和后续恢复检查点。检查文件系统空间、inode 和用户硬配额。大项目应分批并安排备份保留期，不要为了腾空间先删原件。
5. 启动新控制端前，按[升级手册](GATEWAY-UPGRADE.md)验证 `executionOnly: true`、已移除共享 `cloudcli` 登录字段、使用同一份网关程序。旧共享实例保持停止。核对管理端的用户信息与资源限制，用户必须处于停用状态。如果原应用层用户尚未登记 Linux 账号，工具会在切换时登记已验证的目标账号。

## 预检清单

在 root 专有目录准备权限为 0600 的普通 JSON 文件。脚本用 `--map` 指定它。所有示例只含占位 ID。不要在清单中填写 Key、登录凭据、项目名称、任意源目录或目标目录。

```json
{"version":1,"gatewayUser":"workspace"}
```

默认 `plan` 只读。先在维护窗口中对已停止写入的原环境执行最小清单。工作目录为已核验的源码根目录。

```sh
python3 -ISB vps/gateway/migrate_workbench.py --map /root/sr-inventory.json
```

输出包含网关和配置版本、用户、稳定 Key ID、映射、目录、会话、定时和技能数。没有返回会话标题、原始项目路径、Key 摘要、配置正文或对话内容。未分配项目和不可识别的记录不会自动认领。`--image` 仅供测试代码使用，不能用于部署。

按[执行服务手册](EXECUTION-SERVICE.md)首次登记目标用户时加入 **`--preserve-legacy-path`**，保持 `--verified-engine` 列表为空。核对 `--verify`，暂不登录。明确停止目标 worker 的 socket 和 service、控制网关及旧共享 CloudCLI。用 [systemctl](https://man7.org/linux/man-pages/man1/systemctl.1.html) 核对 `LoadState`、`ActiveState` 和 `SubState`，暂停可能唤起服务的外部定时器。后续每次部署、核验和登录都要保持同一项目路径约定。

- 原项目位于 `/home/<工作账号>/claudefans-projects/<稳定 Key ID>/<名称>-<六位后缀>`。新副本位于 `/srv/smartrouter/users/<用户 ID>/projects`。仅该 UID 的服务通过 [systemd 的私有挂载](https://man7.org/linux/man-pages/man5/systemd.exec.5.html) 在旧路径看到自己的副本。执行前检查两处是否指向同一设备和 inode。不会把管理员的 HOME 暴露给该服务。
- 新用户的 `home`、`state`、`projects` 必须为空。旧目录不支持改写为任意工作根。非标准路径和不明归属保留原数据，交管理员核对。
- 数据库以 SQLite 的 [只读 immutable 模式](https://www.sqlite.org/uri.html) 打开，必须是静止、一致的数据库。存在未归并的 WAL 或事务日志时停止。用源应用和正常数据库维护流程检查和完成检查点，**不要直接删除日志**。
- 项目不跟随软链接、多硬链接、设备、FIFO 或嵌套挂载。检查 [Linux 挂载表](https://man7.org/linux/man-pages/man5/proc_pid_mountinfo.5.html) 以识别[普通挂载判断](https://docs.python.org/3/library/os.path.html#os.path.ismount)可能漏掉的同文件系统绑定。含链接的工作树先在副本中检查依赖、生成物或 Git 工作树，不能把外部文件自动解引用复制。

每批使用新的随机 32 位小写十六进制批次 ID。用本批实际值替换示例，各命令传入同一份清单。

```json
{
  "version": 1,
  "gatewayUser": "workspace",
  "userId": "0123456789abcdef",
  "batchId": "1234567890abcdef0123456789abcdef",
  "keyIds": ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"]
}
```

## 试迁移与切换

```sh
tool=vps/gateway/migrate_workbench.py
plan=/root/sr-batch.json
python3 -ISB "$tool" --map "$plan" --mode plan
```

退出码 2 表示存在 `blocked` 原因或 `conflicts`，请先处理后再取新的计划。只在清单、数量和归属已复核、没有冲突时，使用输出中的完整 `fingerprint`。若文件内容、权限、数据库、部署或清单发生变化，旧指纹不能继续使用。每条命令独立执行，出现失败即停止。

```sh
fp='<已复核的 64 位 fingerprint>'
python3 -ISB "$tool" --map "$plan" --mode stage --expect "$fp"
python3 -ISB "$tool" --map "$plan" --mode verify --expect "$fp"
```

`stage` 建立 `/var/lib/smartrouter/migrations/<批次 ID>`，只允许 root 访问。保留网关程序、配置、状态、数据库、相关单元、目标配置、选中项目和会话、文件原始模式及 ACL。网关状态目录会出现 `.migration.json`，用于阻止未完成时启动网关或重装。`verify` 核查源和备份、目标文件清单、逐文件摘要、私有所有者和权限、项目与会话行、外键与时间。目标用户依然停用，路由尚未切换。

- 私有数据库仅导入核对过的项目和会话元数据。保留项目绝对路径和线程 ID，只调整已验证的私有日志文件指针。共享登录表、任意 SQL、旧账号、管理员模型及 SSH 配置不会导入。新 CloudCLI 在该用户下首次启动时创建自己的本地身份。
- 原生 Codex 会话核对稳定 Key、项目、rollout 文件、元数据 ID 和 `cwd`。CloudCLI 自动扫描原生线程生成的重复行只作为索引识别。两套真实会话可并存。Claude 仅接受能复核目录、线程和工作路径的记录。缺失日志、已替换且需要人工核对的分支、无法验证的 Antigravity ACP 续接均会阻止此批，禁止偷偷新建对话替代。
- 项目文件和同用户的个人 Skill 一起核对。公共清单仍由管理员维护。迁移后项目 Skill 全部待审，主机回连、文件、技能和原生完全放行授权需重新检查。按 Key 保留仍归属该 Key 的置顶项目、普通区手动顺序、待命名会话、原目录值和项目提示，递增绑定版本，重新授权回连后再核对电脑。后台任务记录保留在原环境和备份，切换时不会在新执行服务重放。预检中的 `unconfirmedTasks` 表示无法确认结果的历史记录，切换前需独立核对。若出现 `task-not-drained`，请在原环境核实执行结果及续聊是否已结束，再重新预检。未迁入的过期附件、失败计划和旧登录等材料由原环境和受保护的备份保留，不自动重投。
- 试迁移前后应独立核对数量、摘要、审核项与日志。通过后再单独执行切换。

```sh
python3 -ISB "$tool" --map "$plan" --mode switch --expect "$fp"
```

工具重复校验，并将控制状态作为最后一次原子替换。完成后用户仍为停用。按原部署参数恢复 socket，核验服务与账号，在该 UID 下完成[独立登录](EXECUTION-LOGIN.md)。只开放已单独验证的引擎。先对测试用户恢复控制网关并通过管理端显式启用，切勿启动原共享写入方。对比项目、列表分页、搜索、历史、旧线程续接、权限、目录版本、上传和下载、Skill、计划、限额、断线回连、重启及跨 Key 拒绝。通过后再处理下一批。

## 中断恢复与停用回退

先维持隔离和停服，检查用户仍为停用，保留日志、原清单和指纹。锁存在时禁止手动删除标记或直接覆盖状态。

| 现场 | 处理 |
| --- | --- |
| 已完成 `stage`，尚未切换 | 修复临时问题后以原指纹重试 `verify`、`switch`。若已决定放弃或试复制不完整，用 `--mode abandon --expect "$fp"` 核对旧路由未改变后释放维护标记。保留部分副本和备份。重新试迁移前先由管理员将失败副本移交受保护存储，检查目标空目录与 ACL，改用新批次 |
| `switch` 已写盘但还有维护标记，或 `rollback` / `recover` 在发布路由时中断 | 用该操作原有的 `--expect` 和 `--mode finish` 对照落盘前后摘要、备份和目标内容。检查 `routesChanged`。未发布时仍以原路由为准，已发布时不重复替换。工具没有足够证据时继续停用，另行恢复受保护副本 |
| 已切换，需要停止服务 | 立即在管理端停用该用户，隔离其连接、下载、运行与计划。不能从管理端停用时先隔离实例，停止写入并保存新增数据。恢复到可以确认停用状态后，才继续下列离线流程 |

```sh
python3 -ISB "$tool" --map "$plan" --mode recovery-plan
```

确认 `action` 和新指纹。`rollback` 先把当下的控制状态、私有数据库、项目、历史、个人技能和附件目录等另存于该批次下的独立检查点，撤下此用户路由并锁定“待恢复”。其他用户的数据与归属不回滚。旧共享执行账号无法保证隔离，故保留独立映射和最新数据，绝不把请求派回共享账号。

```sh
python3 -ISB "$tool" --map "$plan" --mode rollback --expect '<本次 rollback 指纹>'
```

如需恢复程序、服务、配置或权限，先在隔离副本恢复版本相匹配的资料，合并核对切换以来的增量，按[升级恢复流程](GATEWAY-UPGRADE.md)单独验收。保留当前认证、撤销和审计记录。确认目标身份、程序和原私有根正确后，重新执行 `recovery-plan`，核对 `action` 为 `recover`。

```sh
python3 -ISB "$tool" --map "$plan" --mode recover --expect '<本次 recover 指纹>'
```

`recover` 会再存检查点并解除“待恢复”锁，用户仍停用。只有复核实际数据与隔离结果通过后，才在管理端手动重新启用。无法维持隔离时保持停用。不要将旧凭据重新登记为有效 Key。

## 离线复验

- [迁移夹具](../tools/test_workbench_migration.py) 使用独立标记的临时目录与 SQLite，可在 Linux 执行 `python3 -IB -m unittest discover -s tools -p 'test_workbench_migration.py'`。覆盖多批、归属、非标准路径、挂载与链接检查、脱敏、计划、保留新增数据、断电前后及回退恢复。应使用支持 Linux 文件类型的临时目录。
- [网关状态测试](../apps/gateway/test/migration-state.test.ts) 验证恢复阻断、启动模式、合法轮换和重启。[会话分页测试](../apps/gateway/test/project-sessions.test.ts) 核对超过两页的重复索引及归档。
- [隔离的 Linux 实验](../apps/gateway/scripts/linux-execution.py) 用真实 Codex 生成两条线程，再用合成旧库执行四步迁移。独立 UID 下实际启动 CloudCLI 并续接，核对原线程 ID、两轮工作目录、文件字节、列表总数、别名拒绝、轮换与其他 Key、重启后的历史。详见[执行服务验收](EXECUTION-SERVICE.md)。回复来自本地固定模型，不能据此确认供应商授权、计费或真实服务器备份可恢复。
