# rlcd 命令行

`rlcd` 通过本机运行的 RLCD Deck 伴侣管理清单、切换屏幕和同步设备。也可以把 [rlcd-deck 技能](../.agents/skills/rlcd-deck/SKILL.md) 提供给 AI。触发词和简介只用作屏幕文字。

## 常用操作

```powershell
rlcd doctor
rlcd status --json
rlcd groups list
rlcd skills list --group codex --page 2
rlcd preview --group codex --page 2 --output screen.png
rlcd page skills --group codex --page 2
rlcd skills discover --json
rlcd skills match '代码审查' --limit 5 --json
```

- `doctor` 检查本机授权、设备连接和容量。设备离线时仍能管理电脑清单。自动化脚本要判断设备能否同步，请读取 `doctor --json` 的 `canSync`。
- `groups list` 中星号标识当前技能组。按完整 ID、唯一组名或短名选择分组。例如 `grp-codex-tools` 可简写成 `codex-tools`，`agy` 对应 `grp-quick`。页码与条目位置从 1 开始，每页 6 条。
- `preview` 只在电脑上渲染 400 × 300 PNG，报告截断条数和离线缺字。未指定分组或工作页时预览当前屏幕，默认写入 `screen.png`。输出文件已存在时，用 `--output 路径 --force` 明确覆盖。终端和额度页截图可能包含私人内容。
- `page` 会切换在线屏幕，支持 `skills`、`quotas`、`performance`、`terminal`。指定组时默认显示第一页。切换到终端页不会启动终端。
- `skills list` 查看屏幕清单，`skills discover` 和 `skills match` 在伴侣配置的本地技能目录中扫描与检索。结果可能含本机路径。

## 编辑与排序

```powershell
rlcd groups add '我的工具' --id grp-mine --position 1
rlcd skills add --group mine --cmd '$imagegen' --desc '生成或编辑图片' --position 1
rlcd skills edit '$imagegen' --group mine --desc '按描述生成图片'
rlcd groups rename mine '绘图工具'
rlcd groups move mine --position 2
rlcd skills export --group mine -o mine.json
rlcd skills remove '$imagegen' --group mine --dry-run
rlcd groups remove mine --dry-run
```

`skills edit` 也接受 `--position N` 和 `--cmd 新触发词`。可用条目 ID 代替原触发词。PowerShell 中用单引号保护 `$`。组名、触发词和简介的上限分别为 32、48 和 120 个 UTF-16 代码单元。删除和替换实写需加 `--yes`，至少保留一个分组。

保存会更新电脑清单和在线画面。需要立即写入板载离线清单时运行 `rlcd sync`。伴侣重连原绑定设备时也会补同步待提交的版本。用 `rlcd status --json` 检查 `sync.deviceConfirmed` 和 `sync.pendingSync`。

## 批量导入

`rlcd skills export -o backup.json` 导出所有组，可用于备份。将以下内容保存为 UTF-8 的 `commands.json`，可以一次添加多组。

```json
{
  "groups": [
    {
      "id": "grp-project",
      "name": "项目常用",
      "items": [
        { "cmd": "/plan", "desc": "制定计划" },
        { "cmd": "/review", "desc": "审查代码改动" }
      ]
    }
  ]
}
```

```powershell
$plan = rlcd skills import commands.json --dry-run --json | ConvertFrom-Json
if ($plan.ok -and $plan.changed) {
    rlcd skills import commands.json --if-version $plan.previousVersion --json
}
rlcd sync --dry-run --json
```

| 命令 | 影响范围 |
| --- | --- |
| `skills import commands.json` | 合并文件里的分组，已有条目保持位置，新增条目追加到末尾 |
| `skills import items.json --group agy` | 只合并指定组，可传单组导出文件或形如 `[{"cmd":"/demo","desc":"示例"}]` 的数组 |
| `skills import items.json --group agy --replace --yes` | 按文件顺序替换指定组内的条目 |
| `skills import backup.json --replace --yes` | 按文件顺序替换全部分组和条目，未列出的内容会被移除 |

分组与条目优先按 ID 匹配。省略 ID 时按完整组名、组内触发词匹配。导出使用 `trigger` 和 `summary`，导入也接受 `cmd` 和 `desc`。导入重复条目、同组重名触发词或超过 60 KiB 板载容量会报错。没有变化的导入不会增加版本号。

## 主题与布局

```powershell
rlcd theme card
rlcd theme ascii --dry-run
rlcd layout get performance --json
rlcd layout set performance layout.json --dry-run
```

`layout.json` 使用 `{"title":"环境","fields":["climate","clock"],"note":""}` 这样的对象。字段名称和顺序可以参考 `layout get` 输出里的 `available`。主题和布局只影响在线显示，详见[屏幕说明](DISPLAY.md)。

## 脚本调用

- `--json` 让标准输出只包含一个 JSON 对象，成功时 `ok=true`，失败时读取 `error.code` 和 `error.message`。退出码 0 表示成功，2 表示参数或确认选项不全，1 表示其他错误。
- `--dry-run` 不保存、不切页、不写输出文件、不发送同步请求。清单变更会返回拟保存的版本、改动分组及实际序列化后的字节数。试跑与保存需要同一份清单时，使用 `--if-version N` 锁定旧版本。遇到 `VERSION_CONFLICT` 请先重新读取清单，再合并修改。
- `rlcd sync --if-version N` 只同步指定清单版本。同步超时后先核对最新状态，避免重复提交。若网页有未保存内容，CLI 只能看到已保存版本。
- 在 Windows 当前用户下运行。伴侣只监听 `127.0.0.1`，默认端口 18420。自定义端口时用 `--port N` 或 `RLCD_DECK_PORT`。伴侣每次启动都会在 Windows 凭据管理器中更新独立 CLI 授权，关闭时清除。CLI 无需浏览器登录，不能启动终端、发送按键、读写服务密钥或重新绑定设备。

## 从源码安装

在 Windows 上准备 Node.js 22 或更高版本。首次安装从仓库根目录运行以下命令。

```powershell
Set-Location companion
npm ci
npm run build
npm link --offline --ignore-scripts --no-audit --no-fund
& '.\dist\RLCD Deck.exe' --restart
rlcd --help
rlcd doctor --json
```

已装好依赖时可跳过 `npm ci`。使用旧版伴侣时请先结束正在进行的终端或语音会话，再重启以加载 CLI 授权。未建立全局链接时可直接用 `node dist/cli.js status`，开发时可用 `npm run --silent rlcd -- status --json`。在其他目录调用 `rlcd` 需要保留当前源码目录与构建产物。移除链接可运行 `npm unlink --global rlcd-deck-companion`。
