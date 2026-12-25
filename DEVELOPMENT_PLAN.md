# rlcd-deck 开发计划 · ESP32-S3-RLCD-4.2 桌面副屏与语音表情伴侣

**第一项可交付成果是离线也能用的 Skill 速查屏。** 在没有网络、API Key 和任何 Harness 的电脑上，用户能手工建一组中文 Skill，预览并同步到板端。退出伴侣后仍可翻页、切组，重新上电能读回同一份清单。

本文是项目开发与交接基线。第 1 节保留产品决策，第 4 节定义跨端行为，第 6 节逐项验收。所有未勾选项均待验证。M0 的测量结果用于确定实现参数，合成数据和参考工程不能代替本板验收。

| 顺序 | 本阶段交付 | 下一阶段能依赖什么 |
| --- | --- | --- |
| M0 | USB、屏幕、音频与资源原型 | 真机数据、可复用的测试向量、分项风险清单 |
| M1a | Skill 首页、双主题、离线缓存、配置台 | 可独立使用的副屏，断线与掉电可恢复 |
| M1b | 五个 Harness、额度、系统与环境监控 | 各采集器可单独失效，Windows 退出与恢复可验证 |
| M2 | 伴侣托管的 `pi` / Shell 终端 | 中文对齐、持续滚屏、可控的快捷操作 |
| M3a | 长按唤醒、MOSS 双向语音 | 播放、插话、挂断、用量核对完整跑通 |
| M3b | 自定义唤醒词、完整表情（39态+10特效与双皮肤） | 本地 KWS、全量矢量表情与 MOSS 稳定跑通（已按用户决策移除 OpenAI Realtime） |
| M4 | 扩展采集、托盘与 Windows 静默自启 | 纯 USB 有线稳定运行，含托盘、单实例与自启（按用户决策移除 Wi-Fi 与 SD 卡） |

**硬件边界**　Waveshare ESP32-S3-RLCD-4.2 / 4.2B，ST7305 横屏 400×300，单色全反射，无触摸、背光、IMU 和物理 RESET。软件可读按键只有 `KEY=GPIO18`、`BOOT=GPIO0`，`PWR` 控制硬件供电。写板端代码前先通读 Waveshare ESP32-S3-RLCD-4.2 硬件规格。

## 1. 已确认的九项产品决策

| 序号 | 功能 | 实施边界 |
| --- | --- | --- |
| 1 | 架构 | 独立 ESP-IDF 6.1 薄固件，Node.js / TypeScript PC 伴侣，本地 Web 管理页仅监听 `127.0.0.1`。纯 USB-Serial/JTAG 有线连接 + 离线模式（已移除 Wi-Fi、MicroSD 与电池显示）。第三方凭证只留在 PC |
| 2 | Skill 速查 | 默认首页。PC 只读扫描、手工增补、勾选精编、分组排序。LittleFS 保存已确认清单，离线由板端 LVGL 接管 |
| 3 | 终端显示 | PC 通过 `node-pty` 托管 `pi`、`pwsh` 等会话，`@xterm/headless` 解析终端，`@napi-rs/canvas` 栅格化。M2 镜像伴侣持有的会话，附着任意既有窗口另需接入机制 |
| 4 | 主题 | PC 渲染 ASCII 终端风和极简卡片风，网页或按键免刷机切换。板端接收 15,000 B 原生整帧或等价的 PackBits 整帧 |
| 5 | Windows 稳定性 | GPU 通过 `koffi` 进程内调用 `nvml.dll`。管理关机、注销、取消关机、休眠、恢复期间的采集、重连和子进程 |
| 6 | 状态与额度 | 首发 AGY、Codex、Claude Code、DSH、Pi。接入 AGY 本地额度、Codex 限额和 DeepSeek 余额。MOSS 展示时长、用量确认状态和 402 告警。M4 扩展 OpenCode、Cursor、Windsurf |
| 7 | 实时对话 | PC 的 `RealtimeProvider` 仅对接 MOSS-Live-1.1（已按用户决策移除 OpenAI GPT-Realtime）。唤醒后才建立云连接，空闲 20–30 秒自动结束，可配置 |
| 8 | 拾音与唤醒 | ES7210 采集双麦和硬件回采，ESP-SR 执行 AEC，目标为 `MMR`。板端不带 WakeNet / MultiNet 唤醒模型。PC 用 `sherpa-onnx-node` 做中英文关键词检测，保留长按唤醒 |
| 9 | 表情 | LVGL 9.5 迁移 `BotEmotionLVGL` 的 39 态与 10 个特效，兼容 `show_expression`。可选 `0015/lvgl_kawaii_face` 皮肤。仅借鉴 `dsh-pet` 的状态映射，语音全屏时显示两行字幕，结束后回到原页 |

### 保留的限制

- `<upstream>/Waveshare_ESP32_RLCD/` 与 `<upstream>/syna_no_xiaozhi/` 只读，保留原有刷回路径。新代码、构建产物和补丁归入 `rlcd-deck`。
- 不加音乐、歌词、Syna 作者介绍页 `ui_show_about` 或开机作者签名。复用代码、模型和字体时记录来源、版本和许可，保留 MIT 等声明及所需许可文本。
- 不用浏览器 Cookie 或网页抓取钱包余额。不得通过自身代码或依赖在后台轮询 `nvidia-smi.exe`、`wmic.exe`。

## 2. 系统架构与职责

```mermaid
flowchart LR
    subgraph PC["Windows 伴侣 · Node.js / TypeScript"]
        Web["本地配置台"] --> Skills["Skill 扫描与精编"]
        Web --> Term["托管 PTY 与终端解析"]
        Web --> Voice["本地唤醒与语音网关"]
        Skills --> Render["双主题与 1-bit 渲染"]
        Term --> Render
        Collect["Harness、额度、性能"] --> Render
        Render --> Link["设备连接与发送队列"]
        Skills <--> Link
        Voice <--> Link
        Link --> State["页面、按键与设备状态"]
        State --> Render
        State --> Term
        State --> Voice
    end
    subgraph Board["ESP32-S3 · ESP-IDF 6.1"]
        Rx["协议与模式控制"] <--> Cache["LittleFS 清单"]
        Rx <--> Audio["I2S、ESP-SR、Opus 与播放进度"]
        Keys["按键与传感器"] --> Rx
        Rx --> UI["LVGL 离线页与语音页"]
        Cache --> UI
        Rx --> Display["唯一显示任务与 ST7305 DMA"]
        UI --> Display
    end
    Link <-->|USB-Serial/JTAG| Rx
    Voice <-->|唤醒后连接| Provider["MOSS-Live-1.1"]
    Collect --> Balance["DeepSeek 官方余额接口"]
```

在线时 PC 管理工作页、主题和当前分组，板端负责外设、链路状态、离线清单和语音覆盖层。只有板端显示任务可以提交 SPI。采集、云请求、终端输出和文件写入各自排队，任何一项超时都不能卡住按键、音频或心跳。

## 3. 复用清单与需要改造的部分

下表中的本机路径缩写见第 8 节。优先用现有实现，先核对接口、版本和授权范围，再迁入独立工程。

| 模块 | 参考实现 | 实施要点 |
| --- | --- | --- |
| ST7305 | ST7305 面板硬件规格 | 横屏 `(x,y)` 映射为竖屏 `(299-y,x)`，每字节打包 4×2 像素，0 黑 1 白。PC 与固件共享测试图。避开 `PixelIndexLUT[x][300]` 索引冲突和 `*buffer < 0x7fff` 错误阈值 |
| 外设与按键 | `BOARD/config.h`、`panel_button_gestures.h`、`environment_service.cc` | 共享 I²C 由一处初始化。SHTC3 唤醒后各退出路径都尝试发 `0xB098` 休眠，温补可调，实测决定是否用 −4 °C。旧长按阈值 3 秒，按第 4.3 节重做计时 |
| 音频 | `BOARD/config.h`、`AUDIO/codecs/box_audio_codec.cc`、`AUDIO/engines/afe_audio_engine.cc`、`AUDIO/audio_service.cc` | 参考板配置为 24 kHz。指定 Codec 打开回采后选槽 0、1，逻辑输入为 `MR`（一麦加参考）。其注释中槽序为 MIC1、MIC3、MIC2、MIC4。先实测，再把两路麦克风与 MIC3 参考同步送入 [ESP-SR AFE](https://docs.espressif.com/projects/esp-sr/en/latest/audio_front_end/README.html) |
| 表情与字库 | `BotEmotionLVGL`、`docs/EXPRESSION_AGENT_LOOP.md`、`ESP_RENDERER`、`BOARD/FONT-SOURCE.md` | 参考工程面向 466×466 圆屏。重做矩形单色视口、字幕留白和对比度。单独测矢量中间缓冲与字体占用。旧中文字体是子集，预览提示缺字，板端提供占位字符 |
| 状态与语音 | `PC2005-cloud/dsh-pet`、`akdeb/ElatoAI`、`OpenMOSS/MOSS-Live` | 借鉴活动状态和 PC 网关组织方式。实际事件与播放约定见第 4.5 节，服务商差异留在适配器 |
| 本地唤醒 | [k2-fsa/sherpa-onnx 中英模型](https://github.com/k2-fsa/sherpa/blob/master/docs/source/onnx/kws/pretrained_models/index.rst) | 固定 `sherpa-onnx-kws-zipformer-zh-en-3M` 版本、`tokens.txt` 和 `en.phone`，生成 `phone+ppinyin` 关键词。计量本机 CPU、误唤醒和漏唤醒 |
| AGY | `AGY/quota-reader.cjs`、`transcript-watcher.cjs` | 从 `~/.gemini/antigravity/daemon/hub_*.json` 发现本机 LS，经回环地址请求 `RetrieveUserQuotaSummary`。按返回窗口展示 5 小时、周额度和模型分组。会话只提取状态，不转发正文或令牌 |
| Codex | `REPORTER/codex_runtime.py`、`REPORTER/reporter.py` 中的 `CodexQuotaCollector` | 前者只取活动状态。后者每次拉起进程的做法不沿用。用受控的常驻 [App Server](https://learn.chatgpt.com/docs/app-server) 读取 `account/rateLimits/read` 并订阅 `account/rateLimits/updated`，退出时停止重启和轮询 |
| 其余采集 | `steipete/CodexBar`、`dsh-pet`、`BOARD/api_balance_service.cc` | Claude Code 读 `~/.claude/` 状态与用量，DSH 读本机 `/state` 或 `~/.dsh/`，Pi 读 `~/.pi/` 会话和进程状态。PC 调 `GET https://api.deepseek.com/user/balance`，按币种处理 `balance_infos` 空值与多项 |
| 终端与串口 | [microsoft/node-pty](https://github.com/microsoft/node-pty)、`xtermjs/xterm.js`、`@napi-rs/canvas`、`serialport/node-serialport` | 锁定字体、字符宽度规则、窗口大小和原生模块版本。验证中文、组合字符、框线、反色、备用屏及重连 |
| Windows 监控 | `koffi`、NVML、`systeminformation` | 调用 `nvmlInit_v2`、`nvmlDeviceGetUtilizationRates`、`nvmlDeviceGetTemperature`。无驱动或不支持时降级。逐项核对第三方采集方法，[部分 GPU 路径会启用外部工具](https://systeminformation.io/history.html) |

## 4. 跨端协议、页面与交互

### 4.1 USB 与 Wi-Fi 共用的协议 v1

下列参数是原型起点。M0 用同一组字节样例验证 PC 与固件，调整后同步更新本文、协议测试和版本协商。M1a 只要求显示、输入、同步和必要控制，音频通道与相关字段先预留。

#### 连接和帧格式

- `VID_303A&PID_1001` 只用于枚举候选设备。用已绑定的设备标识和 `hello` 确认型号、版本、能力、清单版本、新连接标识 `link_id`。首次多设备时由本机选择，不对第一个串口盲写。未完成握手前不下发用户内容、不接受快捷操作。烧录和监视时伴侣释放串口。
- 两端每 500 ms 发送 `heartbeat`。连续 1.5 秒未收到有效心跳即撤销该连接，预留 0.5 秒给离线页首帧。物理断链立即处理。重连先丢弃旧队列、重做握手，再恢复页面和清单状态。M4 的优先级见第 4.7 节。
- 字节布局如下。多字节整数使用小端，`Len` 仅计载荷，总开销 11 B。`Seq` 按连接、方向和通道分别递增，按 65,536 回绕。重复动作通过业务 ID 去重。

```text
AA 55 | Ver:u8 | Channel:u8 | Flags:u8 | Seq:u16 | Len:u16 | Payload:Len | CRC:u16
```

- `Ver=1`。采用 CRC-16/CCITT-FALSE，`poly=0x1021`、`init=0xFFFF`、不反射、`xorout=0`，从 Ver 到载荷末字节。ASCII `123456789` 校验值为 `0x29B1`。日志 `OK` 的完整示例为 `AA 55 01 06 00 01 00 02 00 4F 4B 0F 3F`。CRC 只用于检错。
- 先检查版本、通道、标志和长度再分配。允许分段到达与连续多帧。完整帧按长度处理，载荷内的魔数不触发重同步。非法头、校验失败或收包超时后从失败候选头的下一字节继续寻找魔数。启动文本可跳过，运行日志改走 UART0 或限速日志帧。

| 通道 | 方向 | 载荷与限制 |
| --- | --- | --- |
| `0x01 DISPLAY_FRAME` | PC → 板 | `Flags=0` 为恰好 15,000 B 的 ST7305 整帧。`Flags=1` 为更短的 PackBits 整帧。解压越界、未耗尽输入或输出长度不符都丢弃，保留上次好帧 |
| `0x02 AUDIO_UP` / `0x03 AUDIO_DOWN` | 板 → PC / PC → 板 | 每包以 `stream_id:u32` 和 `sample_offset:u32` 开头，再放一个 16 kHz、单声道、20 ms 音频包。`Flags=0` 为 Opus，`Flags=1` 为调试 PCM S16LE（640 B）。总载荷上限初设 2,048 B |
| `0x04 INPUT_EVENT` | 板 → PC | UTF-8 JSON，至多 512 B，含 `link_id`、`mode_id`、`event_id`、按键与手势。只接收当前连接和页面的事件。组合键由板端裁决 |
| `0x05 CTRL_JSON` | 双向 | UTF-8 JSON，至多 4,096 B。承载握手、心跳、`time_sync` 校时、每 5 秒的 `telemetry`、页面切换、清单同步、`voice_ui` 状态与字幕、播放控制和回执。需确认的操作携带 `request_id`，返回匹配的 ACK 或错误原因 |
| `0x06 LOG_TEXT` | 板 → PC | 至多 512 B 脱敏文本。拥塞时先丢日志。未定义的 Flags 位均置零 |

#### 显示与流量控制

1. PC 生成横屏 1-bit 原生帧。PackBits 按整帧连续编码，有符号控制字 0…127 后跟 1…128 个原文字节，−127…−1 后接一个值并重复 `1−控制字` 次，−128 为空操作。压缩后不小于 Raw 就发 Raw。v1 不依赖前帧，增量编码须另行协商基帧、重同步和关键帧。
2. 每个方向只有一个写队列，已发一部分的帧须完整收尾。挂断、停止播放和保活优先，其次是音频与输入，再发清单块、画面和日志。限制串口未完成写入量，画面只留最新一张待发帧。以板端 `frame_done(seq)` 或等价的可用缓冲通知控制在途数量。
3. 切换页面、主题或语音覆盖层时，PC 清空未发的旧画面，串行发送携带新 `mode_id` 的 `mode_set`。板端丢弃旧模式待显示帧，等在途 DMA 完成后切换并回 `mode_ready`。确认进入工作页后才发首张整帧。语音页由 LVGL 独占，PC 暂停推屏，心跳、按键、音频和字幕继续传输。
4. 接收和校验使用暂存区，显示任务独占 15,000 B 内部 DMA 发送区。DMA 完成前禁止覆写。单笔发送显式设 `max_transfer_sz >= 15000`，分段方案需验证完整窗口。[ESP-IDF 6.1 默认 DMA 上限为 4,092 B](https://docs.espressif.com/projects/esp-idf/en/v6.1/esp32s3/api-reference/peripherals/spi_master.html)。LVGL 等最后一个脏矩形处理完再提交整帧，正确通知每次 flush 完成。

### 4.2 页面与离线行为

| 页面 | 内容与交互 |
| --- | --- |
| 1 · Skill 默认首页 | 分组名、页码、连接与电量状态，正文显示 5–7 条命令和简介。离线按相同顺序显示已提交清单，尽量恢复上次分组和页码，失效则退至第一组第一页 |
| 2 · Harness 与额度 | 五个状态灯、AGY 周期额度、Codex 限额、DeepSeek 余额和 MOSS 时长及用量状态。显示数据来源和更新时间，不可用与零余额分开 |
| 3 · 性能与环境 | CPU、RAM、GPU 占用与温度、磁盘、网速趋势、SHTC3、PCF85063、板端电池估计。仅 USB 供电时 ADC 不能证明装了电池，存在性未知就显示未知 |
| 4 · 终端 | 托管 `pi` 或 Shell，会话启动、重启、字号、反色及预设由本机配置。离开页面时停止推送终端画面，再进入时发送完整当前画面 |
| 语音覆盖层 | LVGL 表情、状态标记和底部两行字幕。进入时保存原工作页，结束时恢复。无有效连接则显示离线 Skill 页 |

只循环已交付且可用的页面。离线时仅开放本地 Skill 与本地设备操作，提示语音需要伴侣，不保存待重放的输入。首次开机无清单时显示如何连接与创建清单，读盘失败保留故障提示，不自动格式化。

### 4.3 双键与恢复出厂

| 手势 | 工作页 | 语音覆盖层 |
| --- | --- | --- |
| 短按 KEY | Skill → 额度 → 性能 → 终端 → Skill | 挂断并返回 |
| 长按 KEY ≥ 0.8 秒 | 在线切换 ASCII / 卡片主题 | 不执行 |
| 短按 BOOT | Skill 翻页，终端默认翻屏，显式启用后可触发指定预设 | 立即停播、挂断并返回 |
| 双击 BOOT | Skill 切分组，其他页不发指令 | 不执行 |
| 长按 BOOT ≥ 0.8 秒 | 手动唤醒，静音时提示先解除静音 | 不执行 |
| KEY + BOOT 同按 | 3 秒显示配网提示，持续至 10 秒显示恢复出厂提示 | 同左，先结束语音 |

- 去抖后从第二键按下开始计算组合时长。若首键尚未提交动作，组合键优先，取消两个单键候选，直至双键都松开。已提交长按则本轮不再升级为组合操作。工作页 BOOT 单击等双击窗口结束再提交，初设 300 ms。语音页短按释放即停播，不等双击。长按释放不补发短按。
- 组合时长以第一键松开为止。3 至不足 10 秒只进入配网，未满 3 秒无动作。满 10 秒只执行恢复出厂，提示清除范围，双键均释放后再清除并重启，避免 GPIO0 低电平进入下载模式。配网只更新网络配置，保留清单。
- 恢复出厂清除设备用户 NVS 设置、配对身份和 LittleFS 的清单、备份与临时文件。仅[擦除 NVS](https://docs.espressif.com/projects/esp-idf/en/stable/esp32s3/api-reference/storage/nvs_flash.html)会留下独立文件分区。PC 原稿和 SD 卡不随之清空，重新配对前不得自动回写。

### 4.4 Skill 扫描、精编和同步

**发现与编辑。** 只读扫描 `~/.agents/skills/*/SKILL.md`、`~/.codex/skills/`、`~/.claude/skills/`、`~/.claude/commands/`、`~/.pi/` 的技能与命令目录、AGY 内置和插件命令。允许添加自选目录和手工条目。提取 YAML 的 `name`、`description`，标记 `EXPLICIT OPT-IN` 等手动触发提示，按来源和路径保留同名项。发现池只列出候选，扫描不执行文件或命令。

在“技能清单”中从发现池勾选导入，编辑触发命令、一句话简介、分组和顺序。在“屏幕布局”中逐页选择显示内容，查看 400×300 黑白预览、截断和离线缺字提示。在线布局保存在电脑上，详见[屏幕设置与示例](docs/DISPLAY.md)。清单只同步显示字段、稳定条目 ID 和顺序。保存后分开显示“已保存到 PC”“待同步”“设备已确认”与失败原因。

**一次同步的提交顺序**

1. PC 先保存可恢复的本地版本。`skills_sync.begin` 声明 schema、版本、UTF-8 总字节数和整份原文的 CRC-32/ISO-HDLC。v1 初设总量上限 60 KiB，超过双方协商上限时提示精简，保留板端旧版。禁止截断 JSON。
2. 板端检查空间和版本，同一内容已提交则直接确认。每个 `skills_sync.chunk` 带版本、偏移和至多 2,048 B 原文的 Base64 数据，封装后遵守控制帧上限。按偏移确认，重复块不得重复追加。
3. `skills_sync.commit` 后校验总长度、整份校验值、UTF-8 和结构。写入 LittleFS 非活动副本，关闭并复读验证，再原子切换 `skills.json` 的活动版本，保留上一份好数据。只有提交成功才回最终 ACK。传输失败、空间不足、非法字段都不覆盖旧版。
4. 重启时恢复完整可校验的已提交版本，忽略半写文件。ACK 丢失时通过握手查询版本后再决定是否重传。在线清单变更在确认后生效，离线保存的待同步修改只发给原已绑定设备。

### 4.5 语音、播放回执与用量

**板端音频。** ES8311 放音，ES7210 用四槽 TDM 采集。MIC1、MIC2 为麦克风，MIC3 为播放参考，MIC4 闲置。M0 验证实际槽序、增益和时钟。若沿用 24 kHz 采集，三路同步重采样为 16 kHz 后按实测顺序组装 `MMR`。记录 `MR` 对照结果。AFE 按自身块长工作，再按 320 个单声道采样封装 20 ms 音频。放音前拉高 `GPIO46 PA_CTRL`，队列排空且静默后拉低。播放期间持续采集以支持插话。

**状态机**

1. `idle` 留在工作页，不建立云端语音连接。启用本地唤醒且有可信连接时，板端只向 PC 发送 AEC 后的音频供 KWS 使用。静音状态在板端与网页可见，静音立即停止采集上行、清空缓存并结束当前会话。
2. `waking` 从唤醒词命中或 BOOT 长按判定时开始。PC 同时切换语音页和连接服务商。以 `voice_ui` 传递当前模式的状态、表情和两行字幕。仅在内存暂存唤醒后的限长音频，超时或缓冲溢出时清空并提示重试。
3. `listening / capturing` 待服务就绪后按协议送音频，显示倾听表情和声强。`thinking / tool` 映射思考、查找、工作等状态。`show_expression({name})` 只接受已登记的表情与特效，错误参数回退默认态，不触发终端操作。
4. `speaking` 每次回复分配新 `stream_id`，通过 `audio_start` 关联本次会话和回复。PC 维护云端片段与板端采样位置映射。板端按输出实际消耗量折算到 16 kHz 时间轴，回传 `playback_progress` 和最终 `playback_done`。入队、串口发送成功都不能当作播完。
5. 插话时 PC 按服务商事件发送 `audio_stop(stream_id)`，两端清空对应待播队列。板端返回 `playback_stopped` 及实际已播采样数，拒绝旧流迟到包。插话后保持对话，按键挂断则立即结束。掉线也要停止播放，恢复时不续播旧回复。
6. `cooldown → idle` 仅在用户未说话、无生成、无待播音频且无执行中工具时累计 20–30 秒空闲。连接、生成和工具另设超时，失败进入 `error` 并收尾。先恢复页面和本地控制，PC 在有界等待内完成云端关闭及记账。

| 服务商 | 连接与音频 | 播放、打断和结束 |
| --- | --- | --- |
| [MOSS-Live-1.1](https://platform.moss.cn/docs/reference/moss-live/) | `wss://api.mosi.cn/v1/realtime?model=moss-live-1.1`，仅 PC 握手头携带 Bearer 凭证。发 `attach_session`，等 `session_attached` 并保存 `session_id`，通过 `session.update` 注册工具，确认配置后发 `mic_state` 并设置 `enabled=true`。默认单声道 PCM S16LE 上行 16 kHz、下行 48 kHz，按实际协商转换 | 默认客户端回执模式下按实际进度发送 `playback.chunk.completed`、`playback.completed`。收到 `response.audio.stop` 时停播，确认完整片段并回报 `playback.stopped`。正常挂断发 `session.close`，服务端收到后停表，保持连接等 `session.closed` |

**MOSS 记账。** 本地连接时长用于估时，`session.closed.data.usage` 表示单次连接用量。回执缺失或异常断线时用 [GET /v1/sessions/{session_id}/usage](https://platform.moss.cn/docs/reference/moss-live-usage) 补查。按会话保存累计快照，不能再叠加单次回执。`pending` 显示待确认并稍后重查，查不到不能记零。用量、预计费用和钱包余额分栏，结算以账单为准。[HTTP 402](https://platform.moss.cn/docs/errors-and-limits/error-codes) 提示计费失败或余额不足，停止自动重试。M4 可选接入官方 [MCP get_usage](https://platform.moss.cn/docs/mcp/tools)，需要[单独登录授权](https://platform.moss.cn/docs/mcp/auth)，未授权不影响语音。

### 4.6 PC 权限、采集与 Windows 生命周期

- **配置台。** 只监听 `127.0.0.1`。本机启动伴侣后用一次性随机凭证建立管理会话，凭证不写入日志。校验 Host、浏览器 Origin 和会话，写操作校验防跨站令牌，浏览器 WebSocket 升级也做认证。扫描结果、字幕、终端内容按不可信文本渲染，限制扫描范围、文件大小和请求体积。[OWASP WebSocket 指南](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html)
- **终端。** [node-pty 的子进程继承父进程权限](https://github.com/microsoft/node-pty#security)。伴侣以普通用户运行，只在已认证的本机配置台创建或修改预设。默认只读镜像，设备快捷操作需单独启用。PC 仅把当前会话允许的预设编号映射为固定操作，不接受设备提交的命令文本。筛选传给 PTY 的环境变量，禁止透传语音、余额等网关凭证。
- **采集器。** `HarnessProvider`、`BalanceProvider` 和系统监控各自设置超时、缓存期和退避。返回来源、更新时间、数据状态和可选值。未安装、需登录、过期、不可用分别显示。过期值带时间戳，切换账号时清空旧值。采集失败不能改变其他页面状态。
- **生命周期。** 由隐藏顶级窗口和消息循环处理 [Windows 会话通知](https://learn.microsoft.com/en-us/windows/console/registering-a-control-handler-function)。`WM_QUERYENDSESSION` 快速响应，暂停新任务。`WM_ENDSESSION` 确认退出时停止采集、重试、语音与所管子进程，取消退出时恢复。`SetConsoleCtrlHandler` 辅助处理控制台事件。用 [WM_POWERBROADCAST](https://learn.microsoft.com/en-us/windows/win32/power/wm-powerbroadcast) 处理睡眠与恢复，恢复后重新枚举、握手，不自动重建付费会话。
- **数据最小化。** 第三方凭证由 PC 系统凭证存储管理。设备只收显示所需数据和自己的配对材料。默认不留原始录音、完整会话、终端正文、令牌或含密钥的请求头。调试回放使用脱敏或合成样本。

### 4.7 单一活动链路与故障恢复

按“已握手的已绑定 USB → 已认证 Wi-Fi → 离线 Skill”选择，始终只有一个活动控制端。首次使用可通过本机确认绑定 USB 设备。M4 通过本机 USB 或板端物理确认完成配对，设备 WSS 与管理页面分端口、分权限。mDNS 或手动 IP 仅负责发现，连接时验证双方身份，不使用自定义 UDP 广播。

切换时撤销旧 `link_id`，丢弃旧画面、输入和语音，停止旧会话并按新连接重同步。Wi-Fi 尚未就绪就先在 2 秒预算内显示缓存，后台继续重连。USB 恢复并握手成功后才抢回控制。保持供电是拔线继续显示的前提。只有 USB 供电时，验收断电保存和再次上电离线启动。

## 5. 目录规划

```text
rlcd-deck/
├── DEVELOPMENT_PLAN.md            # 开发与验收基线
├── THIRD_PARTY_NOTICES.md         # 第三方来源、版本与许可
├── firmware/
│   ├── CMakeLists.txt
│   ├── partitions.csv             # 16 MiB Flash，分区按 M0 结果确定
│   ├── sdkconfig.defaults         # Quad Flash、Octal PSRAM、ESP-IDF 6.1
│   ├── components/
│   │   ├── st7305_panel/          # 像素映射、显示任务、DMA
│   │   ├── board_peripherals/     # 双键、音频外设、环境、RTC、ADC、SD
│   │   ├── link_protocol/         # 组帧、握手、流控、USB 与 WSS
│   │   ├── skill_cache/           # LittleFS 提交与恢复
│   │   ├── local_ui/              # 离线页、语音覆盖层和字体
│   │   ├── aec_audio/             # TDM、AFE、Opus、播放进度
│   │   └── bot_emotion/           # LVGL 表情适配
│   ├── main/
│   └── tests/
├── companion/
│   ├── package.json
│   ├── tsconfig.json
│   ├── src/
│   │   ├── transport/             # 设备身份、串口、WSS 与队列
│   │   ├── lifecycle/             # Windows 消息与受控进程
│   │   ├── collectors/            # system-nvml.ts、harnesses/、balances/
│   │   ├── skills/                # 扫描、精编、清单同步
│   │   ├── renderer/              # 双主题与终端栅格化
│   │   ├── terminal/              # PTY 与快捷操作
│   │   ├── voice/                 # KWS、服务商适配、播放映射与用量
│   │   └── web/                   # 本地认证、配置和预览
│   └── tests/
├── protocol/fixtures/             # 固件与 PC 共用的帧、像素及故障样例
└── docs/                          # 协议明细、测试记录、恢复步骤和许可证文本
```

## 6. 分阶段交付与验收

每项通过后在 `docs/` 留下对应提交、软硬件版本、输入样本、测试时长、测量值与异常记录。模拟和真机结果分列。M0 先做影响面最大的实验，音频、云端或可选采集器的阻塞只影响对应功能，不阻塞 M1a 的开发与交付。

### M0 · 技术预研（实测记录见 [docs/M0_REPORT.md](docs/M0_REPORT.md)）

- [x] **构建与恢复。** 激活 ESP-IDF 6.1，编译 esp32s3 最小工程。记录板型、分区、已知可恢复镜像和手动下载路径，首次改写前保留可恢复备份。PC 记录 Node 版本、架构与 ABI，逐个实际加载并调用 `serialport`、`koffi`、`@napi-rs/canvas`、`node-pty` 和 `sherpa-onnx-node`，检查所用监控方法的进程行为。
- [x] **推屏和并发。** 先发四角标记、黑白条纹和汉字样图，对照 PC 预览。再测 Raw / PackBits 整帧，在持续模拟音频上行的同时加入心跳、按键、断连和重连。记录第 7 节指标，分别给出可靠帧率和端到端延迟。把 CRC、像素映射、坏帧恢复样例交给两端共用。
- [ ] **真实音频路径。** 用新版 `driver/i2s_std.h`、`driver/i2s_tdm.h` 验证全双工，记录槽序、时钟、重采样和增益。用仅放音、分别靠近两只麦克风说话、边播边说三组信号对比 MR 与 MMR 的残余回声和近端语音。确认 MIC3 确实跟随播放，不能仅凭初始化成功判定 AEC 通过。（已完成原生 16 kHz 全双工、4 槽映射、MIC3 参考相关性 `-0.597`、放音单讲 ERLE `MR=48.32 dB / MMR=45.43 dB` 与静音通透 `0.88 dB`；待 M3a 补做真人近端说话与双讲实测）
- [x] **资源预算。** 链接 ESP-SR、Opus、LVGL 9.5、中文字库、LittleFS 和代表性复杂表情。记录镜像大小、分区余量、内部空闲内存及最大连续块、PSRAM、帧耗时与音频欠载。先评估 4 MiB 应用分区，再确定 `partitions.csv`。完整功能接入后复测。

**进入 M1a 的依据**是可重复构建、USB 正确显示整帧、按键与心跳可并发、掉线可恢复。音频和表情成功与否分别记录，未验证前不把 MMR、分区容量和动画上限写成实测结论。

### M1a · 可独立使用的 Skill 副屏（实测记录见 [docs/M1A_REPORT.md](docs/M1A_REPORT.md)）

- [x] 完成 ST7305、按键、SHTC3、RTC、ADC、USB 自动发现、握手、离线 LVGL 和 LittleFS。伴侣完成认证、自动扫描、手工清单、预览、双主题和同步。断网、无凭证、无 Harness 时可完整走通首页。
- [ ] **首屏。** 伴侣已运行且设备已绑定，插入 USB 后 3 秒内显示 Skill 首页。网页和长按 KEY 均能切换两种主题，检查四角、中文、黑白极性、错帧、撕裂与残影。未登录、非法来源、扫描内容中的标记文本均不能触发写操作。（自动化真机首屏 `139.86 ms`、双主题与 Web 安全均已通过；待人工肉眼核对屏面与实按长按 KEY）
- [ ] **离线。** 同步至少两组、其中一组超过一页的中文清单。保持板端供电，分别退出伴侣和断开 USB，2 秒内看到已确认清单，可翻页与切组。仅用 USB 供电时，断电后在无伴侣环境重新上电，清单、排序和分组仍一致。（自动化真机断链接管、离线翻页/切组与 `esptool hard-reset` 无伴侣冷重启恢复已通过；待人工物理拔插纯电源冷启动复核）
- [ ] **异常。** 覆盖空清单、超长文本、缺字、过大清单、空间不足、写入中断电、丢 ACK 和重复同步。恢复后只能读到完整旧版或新版。测试单击、双击、先后按下、0.8 / 3 / 10 秒临界与释放，确保一次手势只有一个预期动作。清除用户数据用测试清单和测试配对验证。（自动化真机容错、恢复出厂清盘与主机 C 按键状态机测试均已通过；待人工实体按键与写入中断电实测）

### M1b · 状态、额度与零弹窗监控（实测记录见 [docs/M1B_REPORT.md](docs/M1B_REPORT.md)）

- [x] 实现第 2、3 页。AGY、Codex、Claude Code、DSH、Pi 各验证活动、空闲、未安装或未登录、超时、过期与恢复。AGY、Codex 和 DeepSeek 分别核对额度窗口、币种和更新时间。MOSS 在 M3a 接入前显示未接入。
- [x] 拔掉网络、停止任一采集源、模拟无 NVIDIA 驱动或传感器故障，其余数据和首页照常更新。核对传感器休眠、可配置温补、RTC 校时和电量未知状态。
- [ ] **Windows 实测。** 先用可识别的正常进程确认 [4688 进程创建审计](https://learn.microsoft.com/en-us/windows/security/threat-protection/auditing/audit-process-creation) 或 [Sysmon 事件 1](https://learn.microsoft.com/en-us/sysinternals/downloads/sysmon) 有效，再按伴侣进程树核对启动、持续采集、注销、关机、取消关机、睡眠与唤醒。监控引发的 `nvidia-smi.exe`、`wmic.exe` 启动均为 0 次，相关 `0xc0000142` 弹窗为 0 次，恢复后只有一套采集任务。（非提权进程树采样 `nvidia-smi=0 / wmic=0` 与真 Win32 隐藏窗口 `WM_QUERYENDSESSION/WM_ENDSESSION/WM_POWERBROADCAST` 闭环及单套采集器恢复已通过见 `docs/M1B_REPORT.md`；待管理员启用 4688/Sysmon 并执行真实系统关机/休眠唤醒复核）

### M2 · 伴侣托管的终端（实测记录见 [docs/M2_REPORT.md](docs/M2_REPORT.md)）

- [x] 配置、启动、重启 `pi` 和 `pwsh`。回放固定输出并运行真实 TUI，核对中文宽字符、组合字符、表格线、反色、备用屏、窗口尺寸变化与退出恢复。退出伴侣时妥善结束自己启动的受管终端，不影响其他已打开的终端。
- [x] **持续滚屏。** 输入持续变化时连续测 60 秒，每个 10 秒窗口至少完成 150 张不同画面的 SPI 刷新。过程中按键可切回首页，无卡死或心跳误断。M3b 加入常驻 KWS 后重跑同一测试。（M2 真机 6 个 10 秒窗口分别为 `394/384/384/394/380/393` 帧，均值 `38.82 FPS`；M3b 接入常驻 KWS 并发复跑 6 个窗口为 `389/384/380/382/382/391` 帧，均值 `38.47 FPS`，0 误断/0 解码错/0 欠载，见 [docs/M3B_REPORT.md](docs/M3B_REPORT.md)）
- [x] 默认 BOOT 只翻屏。启用后只触发已绑定预设。双击、组合键、断线重连、旧事件重放和未授权请求均不得额外执行命令。仅在数据表明需要时再设计增量协议。（现有 PackBits 整帧已达 `38.82 FPS`，确认无需增量协议）

### M3a · 手动唤醒与 MOSS 通话（实测记录见 [docs/M3A_REPORT.md](docs/M3A_REPORT.md)）

- [x] 复验 M0 的 MMR 与资源预算。接入双向 Opus、长按唤醒、基本听想说表情、字幕、`show_expression`、静音、挂断和页面恢复。先用模拟事件覆盖延迟、丢包、超时、402 和用量回执缺失。（全量 `0.4.0-m3a` 固件 `1,773.5 KiB` 占 4 MiB 分区 `43%`，MMR ERLE `34.4–46.8 dB` / 0 欠载，真机本地唤醒覆盖层延迟 `4–36 ms`、真实双向 Opus 0 解码错、28 项单测与 4 阶段真机回环均通过）
- [ ] 在已授权的联网测试范围内限定时长和费用，用真实 MOSS 会话核对协商格式、工具参数、首字、播放进度和结束回执。按第 7 节分别记录本地响应、云端就绪和首音。音频播放中途插话，确认两端停止旧回复、迟到包不重播、下一轮上下文与已播内容相符。（本地模拟 MOSS 回环已真机跑通全流程：800 ms 播控 `948 ms` 真实 I2S 节拍回执、第 544 ms 插话确认 `"b1"` + `played_audio_ms=144` 并丢弃 5 个迟到包；待配置真实 MOSS API Key 并获联网测试授权后补跑真实云端与真人口语双讲验收）
- [ ] 静默 20–30 秒自动收尾，长回复和工具运行期间不误挂断。手动挂断、USB 失联、网络异常、伴侣重启均能退出语音页。核对回执丢失后的用量补查，同一会话多次查询不重复累计。仅模拟通过时保留真实服务待验项。（上述全部路径与 USB 突发断链恢复、回执缺失 `pending→confirmed` 补查防重算均已在单测与真机回环通过，且 4 轮通话后 PSRAM 0 B 泄漏、`PA_CTRL=false`；保留真实 MOSS 云端复核待验）

### M3b · 本地关键词与完整表情（实测记录见 [docs/M3B_REPORT.md](docs/M3B_REPORT.md)）

- [ ] Web 可热更新中英文唤醒词。校验词典外词、读音和空输入，新配置加载失败时原词仍可用。用安静、办公噪声、扬声器播报三种场景记录样本数、漏唤醒比例、每小时误唤醒次数与 PC CPU。验证待机无云连接、静音无麦克风上行、长按仍可作为唤醒词兜底。（`worker_threads` 原子热更新、OOV/空输入/回滚校验、3 场景定量评测 Quiet 0%/Office 20%/Speaker 10% 漏唤醒且全部 0 FAR/hr、CPU 3.95%–4.29%、真机待机 0 云连接/静音 0 上行/长按兜底及 M2 60s KWS 并发滚屏均已通过；待真实声学房间真人开口复核）
- [ ] 验证 39 态与 10 个特效的单色可读性、裁切、字幕和工具映射。连续 30 分钟交替听、想、说、插话及回到终端。在持续动画片段达到第 7 节最低帧率，无 `task_wdt` 告警、音频欠载或同状态空闲内存持续下降。（全量 `0.5.0-m3b` 固件 `2,007.4 KiB` 余量 `51%`，真机 BotEmotionLVGL 与 Kawaii 双皮肤 `39/39` 态 + `10/10` 特效 0 裁切全通且实拍 PNG 核验清晰；并发全双工 I2S 持续动画 BotEmotionLVGL `[297, 255]` 帧/`27.58 FPS`、Kawaii `[306]` 帧/`30.55 FPS`，0 欠载/0 看门狗/多轮交替零泄漏；待补完整 30 分钟长时连续老化挂机）
- ~~OpenAI GPT-Realtime 独立适配~~（2026-12-24 已按用户决策从代码与本地配置台彻底移除，实时语音统一仅使用 MOSS-Live-1.1）

### M4 · 扩展采集与 Windows 体验完善（实测记录见 [docs/M4_REPORT.md](docs/M4_REPORT.md)）

- ~~Wi-Fi 配网、mDNS、WSS 备选链路与 MicroSD 日志~~（2026-12-24 已按用户决策从固件与伴侣彻底移除，统一采用纯 USB 有线连接 + 板载 Flash 离线模式）
- [x] 补齐 OpenCode、Cursor、Windsurf 和可配置 JSON Path 余额适配器。仅允许本机授权的目标和凭证组合，异常响应与超时不影响其他采集。可选 MOSS 账户查询与会话用量独立显示。（8 项 Harness、无 `eval` 受控 JSONPath + 按源绑定凭证 + 禁跨源重定向、独立 `moss-mcp-token` 的 MOSS MCP `get_usage` 查询及第 2 页渲染均已在单测与真机套件通过）
- [ ] 验证 Windows 静默自启、托盘静音与退出、单实例、休眠恢复，重跑 M1b 进程审计。（真 Win32 单实例互斥、静默自启 `.vbs`+`HKCU Run`、系统托盘单击/双击/右键菜单、`WM_POWERBROADCAST` 休眠恢复、持久化本机 Web 登录 Cookie 与 50 ms 连续子进程树审计 `nvidia-smi=0 / wmic=0` 已通过；待重启电脑实测开机静默自启）

## 7. 测量依据、性能目标与调整条件

### 7.1 带宽预算

下表为审查阶段的**软件合成样例**。Python 3.11、Pillow 12.3.0、微软雅黑和 Consolas，灰度阈值 128。先按本板横屏公式写入 15,000 B 原生帧，再用动态规划计算整帧 PackBits 最小长度。滚动样例每次移动一行。只统计载荷字节，实际内容和编码器会改变结果。

| 场景 | 样本数 | 中位数（B） | P95（B） |
| --- | ---: | ---: | ---: |
| 6 条中文 Skill 与分隔线 | 1 | 8,598 | — |
| 50 列 × 18 行测试日志 | 32 | 10,102 | 10,111 |
| 50 列 × 18 行密集随机字母数字 | 32 | 14,207.5 | 14,247 |

全白样例为 236 B，无相邻重复字节时为 15,118 B。预算按 Raw 回退上限计算，`(15000 + 11) × FPS` 在 15 FPS 时为 **225,165 B/s**，40 FPS 时为 **600,440 B/s**。另计 USB、控制和音频开销。待机单向 16 kHz PCM 调试载荷为 32,000 B/s，Opus 按实测码率计。真机尚未验证持续吞吐。

### 7.2 验收口径

| 指标 | 测量方法 | 目标与处理 |
| --- | --- | --- |
| 画面 | 板端记录不同内容帧的 SPI 完成数、丢帧、队列峰值、按键到刷屏的 P95。物理可见延迟另用录像确认 | M2 滚屏最低 15 FPS。40 FPS 为优化目标。静态页按变化刷新，不重复发送凑帧 |
| 语音交互 | 起点为 KWS 命中或长按判定，分别记录覆盖层首帧、服务商就绪、扬声器首音的 P50 / P95。手势本身的 0.8 秒单列。记录网络、样本数、失败数和超时数 | 本地唤醒画面 P95 目标低于 150 ms。原 500 ms 作为云端就绪优化目标，按服务商分别报告。建连时提示等待，首字不得丢失 |
| 本地表情 | 在持续动画下按每 10 秒实际完成的不同帧计数，同时测音频欠载与看门狗 | M3b 每个完整窗口至少 250 帧，即 25 FPS。30–60 FPS 为优化范围。先降非必要特效复杂度，保证音频与按键可用 |
| 内存与稳定性 | 记录镜像与分区余量、内部最大连续空闲块、PSRAM、音频队列和重连次数。比较热身后同一工作状态 | 数值不足时先定位具体缓冲、字库或组件，再调整分区或显示策略。不能只看 15 KB 显存 |

USB 串口拥塞时依次检查积压、刷新频率、压缩收益和串口读写阻塞。保留 Raw 基线对照。若仍需 TinyUSB 双 CDC，单独评估 [ESP32-S3 共享 USB PHY](https://docs.espressif.com/projects/esp-usb/en/latest/esp32s3/usb_device.html) 对枚举、JTAG、刷机与恢复的影响，再决定是否切换。

## 8. 本机交接与 Git 管理

### 8.1 工具链与设备

审查时本机为 Windows x64，Node.js `v22.19.0`（ABI 127），ESP-IDF 头文件版本 `6.1.0`。这些是环境记录，原生模块与固件兼容性按 M0 实测。ESP-IDF 激活脚本可在 Windows PowerShell 5.1 使用。以下命令只列出候选串口，不自动选端口或烧录。

```powershell
. "<IDF_PATH>/export.ps1"
Get-CimInstance Win32_SerialPort |
    Where-Object { $_.PNPDeviceID -match 'VID_303A&PID_1001' } |
    Select-Object DeviceID, PNPDeviceID
```

16 MiB Quad Flash、8 MiB Octal PSRAM。禁止占用 GPIO26–37。MicroSD 固定 CLK38、CMD21、D0 39。串口不硬编码 COM 号。环境、上游版本或板子变更时，按 [AGENTS.md](#) 复核相关参数。

### 8.2 复用路径速查

| 缩写 | 本机位置 |
| --- | --- |
| `BOARD` | `<upstream>/Waveshare_ESP32_RLCD/xiaozhi\overlay\main\boards\waveshare\esp32-s3-rlcd-4.2` |
| `REPORTER` | `<upstream>/Waveshare_ESP32_RLCD/reporter` |
| `AUDIO` | `<upstream>/xiaozhi-esp32/main/audio` |
| `ESP_RENDERER` | `esp32_vector_renderer.cpp` |
| `AGY` | `~/.gemini/config/plugins/hachimi-pet/app/electron` |
| 表情协议 | `EXPRESSION_AGENT_LOOP.md` |

旧版 `SynaReporter.exe --worker` 关机弹窗的排查记录为 `eeb7e4cc-19ba-4b3c-82dd-a02bcf08d344`。重点回归每秒启动监控子进程、退出期间重复重试和关机收尾。参考目录均为本机开发线索，发布程序不得依赖这些绝对路径。

### 8.3 版本管理

- 本目录为独立 Git 仓库，主分支 `main`。每个可复验的改动连同对应测试一起提交，提交说明指明模块与目的。协议、行为或验收条件变更时同步更新本文和测试样例。
- 跟踪应用源码、依赖清单与锁文件、`sdkconfig.defaults`、分区表、脱敏测试样例、第三方声明及验收记录。记录所复用工程的版本或提交，避免直接嵌套旧仓。
- `.gitignore` 排除本机配置、凭证、个人清单、构建缓存及原始诊断数据。将本地状态置于 `companion/var/`，原始抓包和备份分别置于 `captures/`、`backups/`。提交前用 `git status --short` 和 `git diff --cached` 检查范围。`.gitattributes` 统一文本换行并保护二进制样例。
