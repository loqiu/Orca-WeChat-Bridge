# WeChat Bridge 0.1.1

在微信的 ClawBot 一对一对话发文字，让选定的 Orca Bot 在原对话回复。侧栏名称为「微信 ClawBot」。此版本适用于 Windows 本机 Orca Desktop 1.4.284 或更高版本，需要一个可用的本机 Bot，并能连接微信 iLink。

## 从 ZIP 安装

将 `WeChat-Bridge-0.1.1.zip` 和对应的 `.zip.sha256` 放在同一目录，在该目录打开 PowerShell。此方式已包含二维码生成器，无需安装 Node.js 开发工具或 npm 依赖。

```powershell
$zip = Get-Item -LiteralPath .\WeChat-Bridge-0.1.1.zip
$expected = ((Get-Content -Raw -LiteralPath ($zip.FullName + '.sha256')).Trim() -split '\s+')[0]
if ($expected -notmatch '^[a-fA-F0-9]{64}$' -or (Get-FileHash -LiteralPath $zip.FullName -Algorithm SHA256).Hash -ne $expected) { throw 'ZIP 校验失败' }
$dest = Join-Path $zip.DirectoryName ('WeChat-Bridge-' + [guid]::NewGuid().ToString('N'))
Expand-Archive -LiteralPath $zip.FullName -DestinationPath $dest
$plugin = Join-Path $dest 'wechat-binding'
$orca = $env:ORCA_CLI_COMMAND
if (!$orca) { $orca = (Get-Command orca -ErrorAction Stop).Source }
& $orca plugin validate $plugin --json
& $orca plugin inspect $plugin --json
& $orca plugin install $plugin --environment local --json
```

第一次安装时，Orca 会列出所需权限并返回 `approval_required`。确认插件来源、版本及权限后，运行回执中的授权命令。安装成功后启用插件。若启用操作也要求授权，请核对该次回执。

```powershell
& $orca plugin enable local.wechat-binding --environment local --json
& $orca plugin open local.wechat-binding --panel wechat --environment local --json
```

ZIP 的安装目录是含有 `orca-plugin.json` 的 `wechat-binding` 子目录。仓库也在根目录提供清单、worker 和已构建的面板。GitHub 安装需要能读取对应提交的 Git 凭据，发布者取自仓库所有者，插件键为 `loqiu.wechat-binding`。本地文件夹安装的插件键为 `local.wechat-binding`。两种身份各自保存绑定，同一微信账号只启用一个实例。

通过 GitHub 安装时，先确认分发方提供的完整提交已可从该仓库读取。在能访问仓库的 Orca 主机上执行下列命令，按回执确认授权，再启用 `loqiu.wechat-binding`。

```powershell
$commit = Read-Host '输入可从 GitHub 读取的完整提交 SHA'
if ($commit -notmatch '^[a-fA-F0-9]{40}$') { throw '需要完整的 Git 提交 SHA' }
orca plugin install loqiu/Orca-WeChat-Bridge --ref $commit --environment local --json
```

## 绑定与收发

1. 在侧栏选择接收消息的 Bot，点击「显示绑定二维码」，用本人微信扫码确认。手机提示 PIN 时，在同一侧栏输入。二维码过期后可重新获取。
2. 侧栏显示「已连接」后，从本人微信 ClawBot 对话发送文字。首次消息创建 Bot 的专用会话，后续消息继续使用同一会话。
3. 插件等待本轮完成，把可确认属于本次请求的各段回复合并后发回。若同一会话内的其他输入导致归属不明，插件会停止这次回传。发送结果未知时不会自动重发。当前版本支持单个绑定和个人一对一文字消息。
4. Orca 重启后，打开侧栏恢复已保存的绑定。需要更换绑定时，使用侧栏的「断开绑定」。

## 权限和数据

此插件是以当前用户身份运行的独立 Node.js 进程（`trusted-worker`）。它通过 HTTPS 与微信 iLink 交互以扫码、收信和回信，并调用本机 Orca CLI 列出 Bot、投递文字、读取专用会话历史及投递回执。投递正文会短暂写入系统临时目录，调用结束后清理。微信上发给 Bot 的文字会进入该 Bot 的 Orca 会话。

清单申请 `secrets:own` 和 `storage:own`。前者保存绑定凭据和收信游标，后者保存会话映射、消息处理状态及去重信息。侧栏通过 worker 处理这些操作。二维码由随包的 qrcode-generator 2.0.4 在本机生成。

## 许可证

WeChat Bridge 自有源码采用 MIT 许可证，全文见插件目录的 `LICENSE`。随包的 qrcode-generator 2.0.4 依其原有 MIT 许可证分发，版权归 Kazuhiko Arase，全文见同一目录下的 `LICENSES/qrcode-generator.txt`。

## 从源码构建

需要 Node.js 22 或更高版本。出包脚本使用 Python 3。以下命令在仓库根目录运行，测试使用内存存储、模拟 CLI 和模拟 iLink。

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd test
python scripts/package-release.py
```

`npm.cmd test` 会先从锁定依赖和侧栏模板重建根目录的 `panel.html`。出包脚本收录安装所需的插件文件、上述两份许可证及本说明，输出到 `release/`。
