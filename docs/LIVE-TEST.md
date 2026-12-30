# 专用网关的真实联调

[在线用例](../apps/client/test/live.test.ts) 会使用指定的真实 SmartRouter 测试 Key 新建一个会话，向指定模型发送一条带随机标记的短消息。这会消耗订阅额度或产生费用。每次都需事先取得对实例、账户、引擎和模型的单独授权。禁止使用生产凭据。

## 日常离线回归

只设置 `CF_TICKET_FILE` 不会读取票据、连接网关或调用模型。只有 `CF_LIVE_AUTHORIZATION` 精确等于 `ALLOW_PAID_TEST` 才会启用在线用例，授权后缺少任一目标参数会在读取票据文件前报错。

在仓库根目录运行离线用例。它使用测试根证书、临时随机票据和本机回环 HTTPS/WSS 服务，模拟原生 Codex、兼容 Codex、Claude 和 Antigravity 的回复，验证目标不匹配、拒绝派发、意外断线、延迟历史和清理失败。

```bat
set "CF_LIVE_AUTHORIZATION="
set "CF_TICKET_FILE="
pnpm --filter @claudefans/client exec vitest run test/live-probe.test.ts test/live.test.ts --no-file-parallelism
```

预期离线用例全部通过，真实用例跳过。离线结果不能证明 Linux 身份、真实模型供应商登录或计费正常。

## 管理员准备

1. 使用独立测试实例、专用用户和专用 Key。关闭本机回连（`host: false`），只开放待测引擎所需的权限，确认对应用户已登录供应商。测试期间不要在其他设备使用该 Key，不要安排其他任务。
2. 为本轮新建空项目。不要绑定本机目录、写入私有文件或预设会话。记录 `GET /v1/projects` 中该项目的 `projectId` 原值，以及当前测试 Key 的 `GET /v1/me` 返回的 `keyId`。后者是当前凭据的 `authId`，轮换后会改变。
3. 用 `node -p "require('node:crypto').randomBytes(16).toString('hex')"` 生成独立随机实例标识。通过可信渠道向测试人员交付实例来源、标识、测试 Key 认证 ID 和项目 ID。测试人员应独立核对这些值，勿从待测票据自动推断。
4. 在测试网关配置顶层加入下列 `liveTest` 字段并重启测试网关。标准安装的配置位于网关运行账户的 `.config/claudefans-gateway/config.json`，保留原有其他字段和文件权限。示例中的占位符须全部替换。

```json
{
  "liveTest": {
    "instanceId": "<32 位小写十六进制随机值>",
    "authId": "<当前测试 Key 的 16 位小写十六进制认证 ID>",
    "projectId": "<本轮空项目的 ID>"
  }
}
```

只有匹配当前认证 ID 且关闭回连时，`GET /v1/me` 才会额外返回 `liveTest.instanceId` 和 `liveTest.projectId`。该字段供联调用例核验目标，不能代替测试专用账户的访问控制。

## 单次在线运行

在独立的临时命令行进程内准备开发工具，再设置下列进程级变量。只将 `cf2.` 测试票据保存在仓库外、仅测试人员可读的小型普通文件中。勿把票据正文放进命令行、环境变量、日志或提交记录。

| 变量 | 值 |
| --- | --- |
| `CF_TICKET_FILE` | 专用测试票据文件的绝对路径，文件大小不超过 8192 字节 |
| `CF_LIVE_ORIGIN` | 精确的 `https://IPv4` 或 `https://IPv4:端口`，与票据逐字一致，不带路径或尾斜线 |
| `CF_LIVE_INSTANCE_ID` | 管理员提供的 32 位随机实例标识 |
| `CF_LIVE_AUTH_ID` | 当前测试凭据的 16 位认证 ID |
| `CF_LIVE_PROJECT_ID` | 本轮空项目的 ID，仅含 ASCII 字母、数字、下划线和连字符，最多 2048 个字符 |
| `CF_LIVE_ENGINE` | `native` 为原生 Codex，`codex` 为 CloudCLI Codex，`claude` 为 CloudCLI Claude，`agy` 为 Antigravity |
| `CF_LIVE_MODEL` | 所选通道模型列表返回的精确 `value`，不能用界面显示名代替 |

确认仅本次运行已获授权后，在该进程中最后设置授权开关，只执行指定文件一次。下例适用于 Windows 的临时 cmd 进程。执行结束后关闭该进程，不把开关写入持久环境、开发脚本或 CI。

```bat
set "CF_LIVE_AUTHORIZATION=ALLOW_PAID_TEST"
call pnpm --filter @claudefans/client exec vitest run test/live.test.ts --no-file-parallelism
set "CF_LIVE_AUTHORIZATION="
set "CF_TICKET_FILE="
```

## 判定与收尾

- 发送前核对来源、实例、认证 ID、引擎就绪状态和模型。确认项目唯一、未绑定且目录版本为零，未发现现有会话，Key 无运行或排队任务。以 VS Code 方式连接 WSS，不注册电脑回连。不会创建项目、改绑目录、选择首个项目或更换模型重试。
- 新会话的创建响应、详情和空历史必须相符。脚本只发一次，需收到本条消息的派发回执和匹配的引擎、模型、上下文版本。随后强制断开连接，等重新连接和结束通知，再从助手历史核验本轮随机标记及发件箱状态。实际供应商计费、上下文参数和执行账户仍需另行核对。
- 成功和失败都会重新核对目标归属，必要时仅停止本轮确认新建会话的任务，然后请求归档。不会永久删除记录或修改其他项目。若创建响应丢失、归属不明、授权失效、任务无法停止或归档失败，按提示人工核对专用项目。未查清派发状态前不要重跑。
- 每轮结束后移除测试网关的 `liveTest` 配置，重启测试网关并撤销临时 Key。项目列表可能隐藏已归档会话，脚本无法证明项目从未使用。下轮另建一次性项目，重新授权。验收记录区分真实与离线结果，仅记录版本、引擎、模型、通过或失败环节和清理状态。
