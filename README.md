# RLCD Deck

**RLCD Deck** 是一套面向 Waveshare **ESP32-S3-RLCD-4.2 / 4.2B**（4.2 英寸 400×300 全反射无背光单色屏）的开源桌面副屏固件与 Windows PC 伴侣系统。通过一根 USB-C 线（USB-Serial/JTAG）即可将反射屏变成常亮护眼的开发者桌面伴侣：离线/在线中文 Skill 速查、AI 工具用量与余额看板、零弹窗 Windows 性能与环境仪表、托管终端镜像、以及本地关键词唤醒的双向语音表情助手。

> 纯 USB 有线供电与通信设计（无电池依赖、无 Wi-Fi/云端凭证上板），所有第三方 API Key 均仅保存在 Windows 凭据管理器中。

---

## 屏幕预览

| Skill 速查首页（卡片风） | 渲染与网络监控（终端风） | 桌面大字时钟与温湿度 | 自定义性能布局 |
| :---: | :---: | :---: | :---: |
| ![Skill 速查](docs/display/deck-codex.png) | ![渲染监控](docs/display/deck-focus.png) | ![桌面时钟](docs/display/deck-clock.png) | ![自定义性能页](docs/display/deck-custom.png) |

更多排版组合与控制台布局编辑说明见 [docs/DISPLAY.md](docs/DISPLAY.md)，命令行与 AI Agent Skill 管理见 [docs/CLI.md](docs/CLI.md)。

---

## 核心特性

- **四页在线工作屏（免刷机实时自定义布局 & 终端风/卡片风双主题）**
  1. **技能速查**：自动只读扫描本地 AI Agent Skill，支持手工精编、分组排序与原子同步到板载 LittleFS；断开 USB 后由板端 LVGL 9.5 + 内置 10,841 字 1-bit Unifont 中文字库无缝接管，支持翻页、切组与掉电记忆。
  2. **用量与余额**：汇总 AGY、Codex、Claude Code、DSH、Pi、OpenCode、Cursor、Windsurf 运行状态与配额，可选接入 DeepSeek 余额、MOSS 用量/MCP 及受控 JSONPath 自定义余额接口。
  3. **性能与环境**：通过 `koffi` 进程内调用 `nvml.dll` 与 Win32 API 采集 CPU / 内存 / GPU / 磁盘 / 网卡趋势（零 `nvidia-smi.exe` / `wmic.exe` 黑窗弹窗），结合板载 SHTC3 温湿度（可配置温补）与 PCF85063 实时时钟。
  4. **托管终端**：基于 `node-pty` + `@xterm/headless` + `@napi-rs/canvas` 镜像托管的 `pwsh` / `pi` 终端会话，支持中英文栅格化、框线、反色与备用屏，并在控制台提供安全快捷键接管。
- **全双工语音与可扩展矢量表情**
  - 板端基于 ES7210 双麦 + 硬件回采、ESP-SR AEC 消噪与 16 kHz Opus 编解码实现全双工音频；PC 端通过 `sherpa-onnx-node` 本地运行中英文唤醒词检测（待机零云端流量，保留 `BOOT` 长按唤醒），唤醒后对接实时语音后端。
  - 板端基于 LVGL 9.5 + ThorVG PSRAM 脏矩形局部刷屏实现 30+ FPS 矢量表情引擎，覆盖 **39 种语义表情态 + 10 种单次特效**，默认内置 **原创程序化几何皮肤（`bot_emotion`）** 与 **单色萌系皮肤（`kawaii`）**，并开放简洁的几何生成脚本与皮肤接口供自由替换。详见 [firmware/components/bot_emotion/README.md](firmware/components/bot_emotion/README.md)。
- **Windows 原生体验**
  - 本地 Web 控制台严格绑定 `127.0.0.1` 并启用管理令牌、会话 Cookie 与 CSRF 保护；自带系统托盘、单实例互斥、开机静默自启、休眠/注销恢复与无黑窗原生启动器（`RLCD Deck.exe`）。

---

## 硬件要求

| 组件 | 规格 |
| --- | --- |
| 开发板 | Waveshare **ESP32-S3-RLCD-4.2** / **4.2B**（16 MiB Quad Flash + 8 MiB Octal PSRAM） |
| 屏幕 | ST7305 4.2 英寸单色反射式 LCD（横屏 400×300，1-bit，无背光） |
| 板载外设 | SHTC3 温湿度（I²C `0x70`）、PCF85063 RTC（I²C `0x51`）、ES8311 + ES7210 + NS4150B 音频、双按键（`KEY=GPIO18` / `BOOT=GPIO0`） |
| 连接方式 | 单根 USB-C 数据线接入电脑（USB-Serial/JTAG `VID_303A&PID_1001`） |

---

## 系统架构

```mermaid
flowchart LR
    subgraph PC["Windows PC 伴侣 · Node.js 22+ / TypeScript"]
        Web["本地控制台 (127.0.0.1)"] --> Skills["Skill 扫描与精编"]
        Web --> Term["node-pty 终端镜像"]
        Web --> Voice["本地 KWS 唤醒与语音网关"]
        Skills --> Render["400×300 1-bit 双主题渲染"]
        Term --> Render
        Collect["Harness / 额度 / NVML 性能采集"] --> Render
        Render --> Link["Protocol v1 帧队列"]
        Voice <--> Link
    end
    subgraph Board["ESP32-S3 固件 · ESP-IDF 6.1 / FreeRTOS"]
        Rx["Protocol v1 / USB-Serial-JTAG"] <--> Cache["LittleFS 离线 Skill 缓存"]
        Rx <--> Audio["I2S TDM / ESP-SR AEC / Opus"]
        Keys["双按键 / SHTC3 / PCF85063"] --> Rx
        Rx --> UI["LVGL 9.5 离线页 & ThorVG 表情"]
        Cache --> UI
        UI --> Display["ST7305 SPI DMA 显示任务"]
        Rx --> Display
    end
    Link <-->|USB-Serial/JTAG| Rx
```

---

## 快速开始

### 1. 编译与烧录 ESP32-S3 固件

环境要求：**ESP-IDF v6.1**（或 `>= 6.0`）及 ESP32-S3 工具链。

```powershell
# 1) 激活 ESP-IDF 环境（示例路径，按本机安装位置调整）
# . "$env:IDF_PATH\export.ps1"

# 2) 构建固件
cd firmware
idf.py set-target esp32s3
idf.py build

# 3) 连接开发板并烧录（将 COMx 替换为实际端口）
idf.py -p COMx flash
```

> 仓库已锁定组件版本于 [firmware/dependencies.lock](firmware/dependencies.lock) 和 [firmware/sdkconfig.defaults](firmware/sdkconfig.defaults)，新克隆即可复现构建。

### 2. 安装与启动 Windows PC 伴侣

环境要求：**Windows 10/11 x64**、**Node.js >= 22.0.0**（构建桌面启动器 `RLCD Deck.exe` 时会自动调用 Windows 内置 .NET Framework 4 `csc.exe`）。

```powershell
cd companion
npm ci
npm run typecheck
npm test
npm run build

# 启动伴侣（首次启动会在终端打印本机控制台地址与管理令牌）
npm run dev
```

创建当前用户的桌面与开始菜单快捷方式（构建完成后执行）：

```powershell
cd companion
.\scripts\install-shortcuts.ps1
```

### 3. 可选：启用本地语音唤醒与外部余额/语音服务

- **本地中英文 KWS 模型**：下载 `sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20` 模型文件（`encoder`/`decoder`/`joiner` INT8、`tokens.txt`、`en.phone`）并放置于 `companion/var/models/` 目录下，在控制台「语音助手」页面配置唤醒词即可启用。
- **API 凭证**：MOSS / DeepSeek / 自定义余额 API Key 均在本地 Web 控制台内录入，写入 Windows 凭据管理器，**不会**写入代码或明文配置文件，也**不会**下发到 ESP32-S3。

---

## 自定义表情与皮肤

开源版固件默认自带两套无第三方商标限制的开源皮肤：
- `bot_emotion`：由 [firmware/components/bot_emotion/tools/generate_original_geometry.py](firmware/components/bot_emotion/tools/generate_original_geometry.py) 生成的原创程序化几何吉祥物（39 态 + 10 特效）。
- `kawaii`：单色萌系简笔表情皮肤（灵感源自 `0015/lvgl_kawaii_face`，39 态 + 10 特效）。

如果你想替换成自己的角色剪影、自定义表情包或开发全新皮肤，请查阅 [firmware/components/bot_emotion/README.md](firmware/components/bot_emotion/README.md)。

---

## 目录结构

```text
rlcd-deck/
├── firmware/                  # ESP-IDF 6.1 (ESP32-S3) 固件源码
│   ├── main/                  # 主任务、控制面协议、心跳与环境遥测
│   └── components/
│       ├── st7305_panel/      # ST7305 横屏像素映射、PackBits 解压与 SPI DMA
│       ├── link_protocol/     # Protocol v1 帧解析/CRC16/USB-Serial-JTAG 链路
│       ├── local_ui/          # LVGL 9.5 离线 Skill/时钟页、Unifont 1-bit 中文字库
│       ├── bot_emotion/       # 39 态 + 10 特效矢量表情引擎、kawaii 皮肤与几何生成器
│       ├── aec_audio/         # ES8311/ES7210 TDM 音频、ESP-SR AEC 与 Opus 编解码
│       ├── skill_cache/       # LittleFS 掉电安全离线 Skill 缓存
│       └── board_peripherals/ # I²C 总线、SHTC3、PCF85063 与双按键状态机
├── companion/                 # Windows Node.js / TypeScript 伴侣应用与测试
├── protocol/fixtures/         # 跨端共享协议测试向量与校准图
├── docs/                      # 屏幕布局指南、阶段验收报告与字体许可文本
├── THIRD_PARTY_NOTICES.md     # 第三方开源组件与字体许可声明
├── SECURITY.md                # 安全策略与漏洞反馈渠道
├── CONTRIBUTING.md            # 贡献指南
└── LICENSE                    # Apache-2.0 许可证
```

---

## 贡献与安全

- 欢迎提交 Issue 与 Pull Request，请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。
- 若发现本地控制台鉴权、协议解析或托管终端相关的安全漏洞，请遵循 [SECURITY.md](SECURITY.md) 私密反馈，请勿在公开 Issue 中披露未修复的利用细节。
- 第三方组件、模型与字体（含 GNU Unifont 16.0.04 SIL OFL 1.1）的完整署名见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 许可证

本项目代码采用 [Apache License 2.0](LICENSE) 开源许可。第三方依赖与内嵌字体各自遵循其原有开源协议，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与 `docs/licenses/`。
