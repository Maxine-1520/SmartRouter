# 发布流程

## 研究工作台分支

每次构建在根目录 [CHANGELOG.md](../CHANGELOG.md) 的版本表中加一行，按新到旧补充功能变化、兼容条件和升级或回退注意事项。插件单独修复也要记录。表中的 Android 括号内为 `versionCode`。沿用上游的 `## 2.6` 形式标识主次版本，在正文注明完整版本。仅整理或推送源码时无需新建标签。

1. 核对根目录及 `apps/manager`、`apps/client`、`apps/mobile` 的 `package.json` 版本，检查 Android 的 `versionName` 和递增的 `versionCode`。网关改动需同步 `apps/gateway/package.json` 和 `apps/gateway/src/version.ts`。扩展版本在 `apps/vscode/package.json`。
2. 先按[工作台手册](CODEX.md)检查依赖、类型和测试。在 Windows 根目录按需运行 `pnpm dist:manager`、`pnpm dist:client`、`pnpm --filter smartrouter-workbench package` 和 `pnpm --filter @claudefans/mobile apk:research`。管理端打包会先构建浏览器资源和网关。研究版 APK 使用独立应用标识，首次生成的签名材料需另行安全保管，后续构建先确认同一签名仍可用。
3. 核对内置网关版本、VSIX 清单、APK 应用 ID、签名和版本。把本次交付的文件与摘要放在独立的版本目录，保留可回退的软件和配置。提交前排除安装包、个人配置、密钥与测试数据。

### 2.11.0 的发布前复核

| 步骤 | 交付前检查 |
| --- | --- |
| 版本与产物 | 管理端、客户端 2.11.0，内嵌网关 0.57.0，VSIX 0.5.0，研究版 Android 2.11.0（28）。逐包核对资源、许可、升级路径和回退包。未签名目录包、离线 APK 和调试用证书只用于验收 |
| 环境 | 在隔离副本先按[集成记录](INTEGRATION.md#stage-10)复跑离线测试和[资源测试](SYSTEMD-LAB.md)。按[升级手册](GATEWAY-UPGRADE.md)确认控制端、用户服务与安装器匹配，停发并备份。核查旧版网页的缓存和离线终端，要求重新加载页面 |
| 迁移 | 用[迁移手册](MIGRATION.md)逐用户检查稳定 ID、原路径、技能、任务、历史及旧线程续聊。核实只有一处可写，旧 Key 与未核准引擎均不能继续派发。确认保留现场、恢复检查点与回退方案 |
| 实机 | 在获准的测试实例复验两名用户的身份与权限、模型授权、资源和真实手机保存与分享。按[真实联调说明](LIVE-TEST.md)单独授权收费测试，记录实际账号范围、环境与结果，禁止记录票据正文。目标环境未通过的能力保持关闭 |

Windows 本地未签名构建可在 electron-builder 命令中传入 `--win nsis --x64 --publish never -c.win.signExecutable=false`，保留应用图标和版本资源。分别核对安装器、解包后的应用程序和 app.asar 中的版本，管理端还需核对内置网关与单独交付文件一致。

**下方是上游发布流程。** `scripts/release.mjs publish` 要求跟踪 `origin/main`，会推送主分支和标签并创建 GitHub Release。脚本使用两段式 Android 版本名和原版 APK，未收集研究版 APK 或 VSIX。研究工作台分支不要直接套用这套发布命令。

## 上游发布命令

发布用 `scripts/release.mjs` 一步步完成，都在 Windows 本机的仓库根目录执行（`pnpm release <步骤>` 同样可以）。

```sh
node scripts/release.mjs status            # 看当前状态：版本、上次发布、网关要不要升、令牌和安装包是否就绪
node scripts/release.mjs bump              # 升版本号，并在 CHANGELOG.md 顶部加这一版的表格
#   → 补写 CHANGELOG.md 里的"待写"，提交
node scripts/release.mjs check             # 安装依赖、类型检查、测试
node scripts/release.mjs build             # 打三个安装包，收进 release/v<版本>/
node scripts/release.mjs publish --dry-run # 只做发布前检查
node scripts/release.mjs publish           # 打标签、推送、建 GitHub Release、上传安装包
```

## 版本号

- 管理端、电脑客户端、安卓版**三端共用一个版本号**，每次发布小数点后第一位加一：1.23 → 1.24。package.json 里写三段式（`1.24.0`）。
- **网关单独计数，网关代码每次改动都必须加一**：0.34.0 → 0.35.0。管理端只按版本号判断服务器要不要更新，网关改了版本号不变，服务器就不会升级。
  iPhone 网页版嵌在网关里，所以手机网页版和电脑客户端界面代码（`apps/client/src/renderer`、`apps/client/src/shared`）有改动也算网关改动。

`bump` 会改这些地方：

| 位置 | 改什么 |
| --- | --- |
| `package.json`、`apps/manager`、`apps/client`、`apps/mobile` 的 `package.json` | `version` |
| `apps/mobile/android/app/build.gradle.kts` | `versionName`，`versionCode` 加一（否则手机无法覆盖安装） |
| `apps/gateway/src/version.ts` 与 `apps/gateway/package.json` | 自上次发布的标签以来网关相关代码有改动时加一；`--gateway` / `--no-gateway` 可强制 |
| `CHANGELOG.md` | 顶部加这一版的表格和"待写"占位 |

给 Claude 的说明文字有改动时，记得手动改 `apps/gateway/src/chat.ts` 里的 `GUIDANCE_VERSION`。

## 安装包

`build` 先清掉三个 `release` 目录里的旧安装包，再打包，最后把安装包收进仓库根目录的 `release/v<版本>/`（不进 git，更早版本的目录会删掉）：

- `SmartRouter-Manager-Setup-<版本>.exe`（管理端）
- `SmartRouter-Client-Setup-<版本>.exe`（电脑客户端）
- `SmartRouter-Android-<版本>.apk`（安卓版）
- `SHA256SUMS.txt`、`发布说明.md`（GitHub Release 的正文：CHANGELOG 这一版的内容 + 下载说明 + 校验值）

需要 Android SDK（`ANDROID_HOME`）和 JDK 17+（`JAVA_HOME`）。安卓版用 `%USERPROFILE%\.smartrouter\android-release.jks` 签名，**一定要用同一个签名**，换签名后已安装的手机只能卸载重装。签名文件和口令只保存在本机，请另外备份，绝不能进仓库。

安装包没有代码签名证书，Windows SmartScreen 会提示"未知发布者"，发布说明里已写明处理办法。

## 发布

`publish` 先检查，任何一项不通过都不会发布：

- 工作区干净，当前分支跟踪 `origin/main`；
- 各处版本号一致，版本号比上次发布的新，网关代码改了网关版本也升了；
- `CHANGELOG.md` 有这一版且没有"待写"；
- `release/v<版本>/` 里的安装包齐全、校验值对得上、比版本号改动新；
- 自上次发布以来新增的内容里没有 Claude / GitHub 令牌、私钥、Key、签名口令、`keystore.properties`、`*.jks`、`.env` 等。

通过后：给当前提交打标签 `v<版本>`，推送 `main` 和这个标签（不会强推），在 GitHub 上建草稿 Release、上传三个安装包，全部传完才正式发布。中途失败可以直接重跑，已经传好的文件不会重传。

需要一个 GitHub 细粒度令牌（Fine-grained token），只选本仓库，权限只给 **Contents: Read and write**。放在环境变量 `GITHUB_TOKEN`，或保存到 `%USERPROFILE%\.smartrouter\github-token`（不在仓库里）。

发布前再手动确认：

- [ ] 在一台全新的 VPS 上走一遍 README 的"快速开始"。
- [ ] 用新管理端升级已有服务器的网关，确认旧客户端仍能连上。
