# 第三方声明

SmartRouter 本身以 GNU AGPL-3.0 发布（见 [LICENSE](LICENSE)）。下面列出的第三方代码和组件保留各自的许可。

## Safe Code

SmartRouter 基于 [Safe Code](https://github.com/Muchuaner/safe-code) 发展而来（参照的上游版本：提交 `ac046fb`，Safe Code 0.4.24）。
原项目源码已从本仓库移除，以下文件的全部或部分源自 Safe Code：

- `vps/agent/agent.py`、`vps/agent/network.py`（部署端与出入口 IP 策略；已删去不再使用的功能）
- `vps/probes/resource_stats.py`、`vps/probes/claude_usage.py`（额度探测；新增重置时间解析）
- `packages/core/src/probes/ipPurity.ts`（解析逻辑移植自 `IpIntelligenceService.cs`）
- `packages/core/src/ip.ts`（移植自 `IpPolicy.cs`）
- `apps/gateway/src/pricing.ts`（移植自 `pricing.py`）
- `apps/client/src/main/hostbridge-install.ps1`（改编自 `HostBridgeInstall.ps1`）

这些文件随 SmartRouter 整体以 AGPL-3.0 分发，其中源自 Safe Code 的部分同时保留 Safe Code 的 MIT 声明：

```
MIT License

Copyright (c) 2026 Safe Code contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## smarttree

客户端的消息渲染、复制为 Word、上下文圆环、翻页按钮、搜索、设置页等部分移植自作者本人的 smarttree 项目，
相关文件开头均有注明（`apps/client/src/renderer/src/rich/`、`components/UsageRing.tsx`、`components/SettingsModal.tsx` 等）。

## 随安装包分发的组件

| 组件 | 用途 | 许可 |
| --- | --- | --- |
| [Win32-OpenSSH](https://github.com/PowerShell/Win32-OpenSSH) 10.4.0.0p1-Preview（未修改的 `OpenSSH-Win64.zip`） | 客户端的本机远程控制（sshd） | 见压缩包内 LICENSE.txt；构建时校验固定的 SHA-256，安装时核验微软数字签名 |
| Electron / Chromium | 桌面应用运行时 | MIT；Chromium 各组件许可见安装目录 `LICENSES.chromium.html` |
| React、antd、@ant-design/icons、dayjs | 界面 | MIT |
| markdown-it、markdown-it-texmath、KaTeX、mathml2omml | 消息渲染、公式、复制公式到 Word | MIT |
| highlight.js | 代码高亮 | BSD-3-Clause |
| ssh2、ws | SSH 与 WebSocket | MIT |
| [OkHttp](https://github.com/square/okhttp)、Okio、Kotlin 标准库 | 安卓版的 HTTPS 与 WebSocket（证书固定） | Apache-2.0 |
| [CodeMirror 6](https://codemirror.net/)、Lezer 及配套组件 | 工作区文件编辑 | MIT，完整许可见下文 |
| js-yaml | 读取技能文件的名称和描述 | MIT |
| [Lucide](https://lucide.dev/) | 桌面图标 | ISC，部分图标源自 Feather（MIT） |
| [xterm.js](https://xtermjs.org/) 与 addon-fit | 终端渲染及尺寸调整 | MIT |
| [node-pty](https://github.com/microsoft/node-pty) | Windows 伪终端 | MIT |

工作区功能改编自 FranciscoLaurent 提交的 [PR #1](https://github.com/Maxine-1520/SmartRouter/pull/1)，沿用本仓库许可证。

## 服务器上的软件

Ubuntu、XFCE、xrdp、Fcitx5、Google Chrome、Node.js、nftables、[CloudCLI](https://github.com/siteboon/claudecodeui) 与 Claude Code 在部署时从各自官方渠道安装，
不随本项目分发，许可与条款由各自提供方给出。Claude Code 受 Anthropic 条款约束，用户以自己的账户授权。

## 数据来源

IP 纯净度数据来自 [Net.Coffee](https://ip.net.coffee)，查询只发送 IP 本身，评分不代表 Anthropic 的判断。

## 编辑器依赖许可

以下按各发行包附带的许可文本归组。

`@codemirror/autocomplete 6.20.4`、`@codemirror/commands 6.11.2`、`@codemirror/lang-css 6.3.1`、`@codemirror/lang-html 6.4.12`、`@codemirror/lang-javascript 6.2.5`、`@codemirror/lang-json 6.0.2`、`@codemirror/lang-markdown 6.5.3`、`@codemirror/lang-python 6.2.1`、`@codemirror/language 6.13.1`、`@codemirror/legacy-modes 6.5.5`、`@codemirror/lint 6.9.8`、`@codemirror/search 6.7.3`、`@codemirror/state 6.7.6`、`@codemirror/streamparser 6.0.0`、`@codemirror/view 6.44.5`

```text
MIT License

Copyright (C) 2018-2021 by Marijn Haverbeke <marijn@haverbeke.berlin> and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

`@lezer/common 1.5.7`、`@lezer/css 1.3.9`、`@lezer/highlight 1.2.5`、`@lezer/html 1.3.14`、`@lezer/javascript 1.5.8`、`@lezer/lr 1.4.14`

```text
MIT License

Copyright (C) 2018 by Marijn Haverbeke <marijn@haverbeke.berlin> and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

`@lezer/json 1.0.3`

```text
MIT License

Copyright (C) 2020 by Marijn Haverbeke <marijn@haverbeke.berlin>, Arun Srinivasan <rulfzid@gmail.com>, and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

`@lezer/markdown 1.8.3`、`@lezer/python 1.1.22`

```text
MIT License

Copyright (C) 2020 by Marijn Haverbeke <marijn@haverbeke.berlin> and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

`@marijn/find-cluster-break 1.0.4`

```text
MIT License

Copyright (C) 2024 by Marijn Haverbeke <marijn@haverbeke.berlin>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

`crelt 1.0.7`

```text
Copyright (C) 2020 by Marijn Haverbeke <marijn@haverbeke.berlin>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

`style-mod 4.1.5`

```text
Copyright (C) 2018 by Marijn Haverbeke <marijn@haverbeke.berlin> and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

`w3c-keyname 2.2.8`

```text
Copyright (C) 2016 by Marijn Haverbeke <marijn@haverbeke.berlin> and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```
