# M0 技术预研与真机测量报告

- **测试日期**：2026-12-23
- **目标硬件**：Waveshare ESP32-S3-RLCD-4.2（`ESP32-S3 QFN56 rev v0.2`，16 MiB Quad Flash `JEDEC 46/4018`，8 MiB Octal PSRAM `AP_3v3`，MAC `3c:0f:02:fa:99:28`，设备 ID `rlcd-xxxxxxxxxxxx`）
- **主机环境**：Windows x64（OS `10.0.26300`），Node.js `v22.19.0`（ABI `127`），npm `11.18.0`，Python `3.11.6`，ESP-IDF `v6.1.0`（GCC `15.2.0`，esptool `v5.3.1`）
- **原始抓包位置（已由 `.gitignore` 排除）**：`captures/m0_audio_budget_report.json`、`captures/m0_cjk_preview.png`、`backups/pre_m0_backup_16mb.bin`

---

## 1. 构建、恢复基线与 PC 原生模块

### 1.1 首次改写前整片 Flash 备份与恢复路径

- 改写前已完整读回并校验整片 16 MiB Flash：`backups/pre_m0_backup_16mb.bin`（`16,777,216 B`，SHA-256：`0a7145e177a18c44397634820d34304150fd3fa005c0aa9e7b049ca6bc1e39a6`）。
- 现役备份镜像解析结果：分区表为 `nvs(16K), otadata(8K), phy_init(4K), ota_0(4032K @ 0x20000), ota_1(4032K @ 0x410000), assets(8M SPIFFS @ 0x800000)`；`ota_0` 为 `proj='xiaozhi' ver='1.0.0' date='Dec 17 2026' idf='v6.0.2'`。
- **恢复命令**（动态查找 `VID_303A&PID_1001` 端口，不硬编码 COM 号）：
  ```powershell
  $idfPy = "<IDF_PYTHON_ENV_PATH>/Scripts/python.exe"
  $port = (Get-CimInstance Win32_SerialPort | Where-Object { $_.PNPDeviceID -match 'VID_303A&PID_1001' } | Select-Object -First 1 -ExpandProperty DeviceID)
  & $idfPy -m esptool --chip esp32s3 --port $port -b 460800 --after hard-reset write-flash 0x0 backups/pre_m0_backup_16mb.bin
  ```
- **手动强制进入下载模式**：若装有 18650 先拔线长按 `PWR` 断电 → 按住 `BOOT (GPIO0)` 不放 → 插入 Type-C（或单击 `PWR`）→ 松开 `BOOT`。
- **实测风险发现（esptool USB-Serial/JTAG ZLP）**：`esptool v5.3.1` stub 在连续 `read-flash` 遇到特定 4 KiB 块（SLIP 转义后恰好 64 B 倍数）会触发 `Packet content transfer stopped`；对受影响 64 KiB 子块回退 `--no-stub`（ROM 1024 B 包）可 100% 稳定读回。运行态 ESP-IDF `usb_serial_jtag` 驱动在 64/128/256 B 整帧边界测试中无此问题（见第 2 节）。

### 1.2 ESP-IDF 6.1 构建与兼容性结论

- 锁定依赖（`firmware/dependencies.lock`）：`idf 6.1.0`、`espressif/cjson 1.7.19~2`、`espressif/esp_codec_dev 1.5.11`、`espressif/esp-sr 2.4.7`、`espressif/esp_audio_codec 2.5.0`、`lvgl/lvgl 9.5.0`、`joltwallet/littlefs 1.22.3`、`espressif/esp-dsp 1.8.0`、`espressif/dl_fft 0.8.0`。
- **已知上游编译兼容点**：`lvgl 9.5.0` 内置 ThorVG `tvgCompressor.cpp:466/470` 在 Xtensa 无符号 `char` + ESP-IDF 6.1 GCC 15.2 `-Werror=type-limits` 下报错；已在 `firmware/CMakeLists.txt` 中仅对 `lvgl__lvgl` 目标局部添加 `-Wno-error=type-limits -Wno-type-limits`，无需修改 `managed_components`。

### 1.3 PC 伴侣原生模块实测（`npm run m0:probe-native`）

| 模块 | 实测版本 | 加载与实调结果 | 备注 |
| --- | --- | --- | --- |
| `serialport` | `13.0.0` | **通过** | 动态发现 `COM3` (`VID_303A&PID_1001`) |
| `koffi` + `nvml.dll` | `3.5.1` | **通过** | 进程内读出 `NVIDIA GeForce RTX 4060 Laptop GPU`（GPU `21%` / 显存 `26%` / 温度 `49°C`），未启动任何 `nvidia-smi.exe` / `wmic.exe` 子进程 |
| `@napi-rs/canvas` | `1.2.1` | **通过** | 400×300 中文渲染 `103.5 ms`（含冷启动字体加载），ST7305 打包 `3.42 ms`，PackBits 压至 `3,229 B`（`21.5%`） |
| `node-pty` | `1.1.0` | **通过** | 成功拉起最小环境变量 `cmd.exe /c echo RLCD_PTY_OK` 并正常退出（`exitCode=0`） |
| `sherpa-onnx-node` | `2.0.4` | **通过** | 成功加载原生 DLL，导出 `KeywordSpotter` 等 28 个 API |

---

## 2. 跨端协议、推屏与并发实测（真机）

### 2.1 跨端共享测试样例与单元验证

- 共享夹具：`protocol/fixtures/protocol_v1_vectors.json`、`calibration_400x300.raw.bin`（15,000 B）、`calibration_400x300.packbits.bin`（5,197 B）、`resync_stream.bin`（121 B）。
- TypeScript（`vitest` 12 项）与 C 主机测试（MSVC `/W4 /WX` 对 `proto_v1.c` + `button_fsm.c`）及板端启动自检 `self_test_ok=true` 均精确一致：
  - CRC-16/CCITT-FALSE(`"123456789"`) = `0x29B1`；CRC-32/ISO-HDLC(`"123456789"`) = `0xCBF43926`
  - `LOG_TEXT "OK"`（seq=1）= `AA 55 01 06 00 01 00 02 00 4F 4B 0F 3F`
  - ST7305 横屏 `(0,0) → 竖屏 (299,0)` 字节索引 `74`、位 `1`

### 2.2 真机 USB 推屏、并发与断链恢复（`npm run m0:bench-display`）

配置：SPI3 `20 MHz` 单笔 15,000 B 内部 DMA 发送（`max_transfer_sz = 16384`），在途流控窗口 `maxInFlight = 2`（由板端 `frame_done` 驱动）。

| 场景 | 时长 | 完成不同帧 | 有效帧率 | 平均线长 / 吞吐 | 端到端延迟 (P50 / P95 / Max) | SPI DMA (P50 / P95 / Max) | 丢帧 / 解码错 |
| --- | ---: | ---: | ---: | ---: | --- | --- | ---: |
| **Raw 15,000 B 滚屏** | 5.02 s | 158 / 158 | **31.50 FPS** | 15,011 B · 461.7 KB/s | 44.82 / 45.48 / 47.34 ms | 6.20 / 6.22 / 6.24 ms | 0 / 0 |
| **PackBits 中文日志滚屏** | 5.02 s | 217 / 217 | **43.24 FPS** | 11,028 B · 465.7 KB/s | 36.53 / 37.05 / 39.91 ms | 6.20 / 6.22 / 6.24 ms | 0 / 0 |
| **并发压测（PackBits + 32 KB/s 连续 `AUDIO_UP` + 心跳 + 坏帧注入）** | 6.05 s | 262 / 262 | **43.32 FPS** | 11,027 B · 466.5 KB/s | 36.55 / 37.65 / 38.43 ms | 6.20 / 6.22 / 6.24 ms | 0 / 0 |

- **并发音频上行**：板端发送 `306` 包（每 20 ms 一包 640 B 16 kHz PCM + 8 B 头），PC 完整接收 **`306/306` 包（198,288 B），0 丢包**。
- **并发控制延迟**：`m0_ping`（10 次）`1.58–2.09 ms`；64 B / 128 B / 256 B USB Bulk ZLP 整倍帧 Ping 为 `1.68 / 1.80 / 2.05 ms`（无卡死）。
- **畸形帧与坏 CRC 恢复**：流中注入垃圾字节与坏 CRC 帧后，板端记录 `rx_bad_headers=1, rx_crc_errors=1, rx_dropped_garbage=18`，立即重同步，后续 0 错误。
- **断链与重连恢复**：强制断口等待 `2.1 s`（超过 `1.5 s` 心跳超时），板端 `link_drops=1` 自动切回离线画面；重新握手耗时 **`5.26 ms`**，重连前后内部堆完全一致（`276,687 B` 空闲，零泄漏）。
- **板载外设实测**：SHTC3（`0x70`）读数正常且每次读后执行 `0xB098` 休眠（原始温度 `22.6–25.8 °C`，湿度 `36.1–43.1%`，暂保持 0 °C 偏置可配置）；PCF85063（`0x51`）初始 OS 置位，经 `time_sync` 后清零并正常走时（`2026-12-23T19:21:01 → 19:21:26`）；电池 ADC 读出 `4155–4161 mV` 且 USB 供电时准确标记 `bat_presence_unknown=true`。

---

## 3. 真实音频路径实测（ES8311 + ES7210 4 槽 TDM + ESP-SR AFE）

### 3.1 ESP-IDF 6.1 全双工时钟与槽序结论

- **时钟与模式**：原生 **`16,000 Hz`** 全双工 `I2S_NUM_0`（**无需 24 kHz → 16 kHz 重采样**），`MCLK = 512 × 16 kHz = 8.192 MHz`，`BCLK = 1.024 MHz`（64 BCLK/LRCK，`MCLK/BCLK = 8`，零告警）：
  - TX（`driver/i2s_std.h` 主模式 → ES8311 DAC）：`data_bit_width=16`，`slot_bit_width=32`（2 × 32 = 64 bits/frame），`ws_width=32`
  - RX（`driver/i2s_tdm.h` 自动全双工从模式 ← ES7210 4 槽 TDM）：`data_bit_width=16`，`slot_bit_width=16`，4 槽 `SLOT0|1|2|3`（4 × 16 = 64 bits/frame）
- **实测 4 槽映射与播放跟踪**（ES8311 音量 `-6 dB`，MIC1/MIC2 增益 `24 dB`，MIC3 参考增益 `+6 dB`）：

| TDM 槽位 | 物理通道 | 静音底噪 RMS | 放音期 RMS / Peak | 削波样本 | 与 TX 播放最大互相关 / 滞后 |
| ---: | --- | ---: | ---: | ---: | --- |
| Slot 0 | **MIC1**（近端麦 1） | 22.6 | 728.5 / 2737 | 0 | `+0.273` @ `-308` samples（声学回声） |
| Slot 1 | **MIC3（硬件 AEC 回采参考）** | **1.1** | **382.8 / 1297** | **0** | **`-0.597` @ `-166` samples**（领先声学回声 142 samples = 8.9 ms，极性反相，+6 dB 增益精确放大 2.08×） |
| Slot 2 | **MIC2**（近端麦 2） | 23.4 | 672.5 / 2559 | 0 | `+0.229` @ `-308` samples（声学回声） |
| Slot 3 | **MIC4**（接 AGND 闲置） | 7.1 | 0.60 / 2 | 0 | `0.060`（无信号） |

### 3.2 ESP-SR AFE `MR` vs `MMR` 对比实测

| 测量项 | `MR`（Slot 0 + Slot 1） | `MMR`（Slot 0 + Slot 2 + Slot 1，开 SE） | `MMR` 静音放音（环境声通透检验） |
| --- | ---: | ---: | ---: |
| 输入 MIC1 / MIC2 RMS | 738.6 / 675.2 | 738.3 / 677.5 | 113.1 / 101.0 |
| 参考 MIC3 RMS / Peak | 382.4 / 1296 | 382.4 / 1296 | 0.61 / 2 |
| AFE 输出 RMS / Peak | 2.84 / 17 | 3.95 / 15 | 102.2 / 451 |
| **回声抑制度（ERLE）/ 通透损耗** | **48.32 dB** | **45.43 dB** | **0.88 dB（近端环境声近乎无损通过）** |
| Feed / Fetch 块长 | 256 / 512 samples | 256 / 512 samples | 256 / 512 samples |
| 内部 RAM / PSRAM 增量 | 71,856 B / 121,816 B | 71,856 B / 121,816 B | 71,856 B / 121,816 B |
| I2S TX 欠载 / RX 溢出 | 0 / 0 | 0 / 0 | 0 / 0 |

- **待人声实测补充项**：上述已验证放音单讲（ERLE > 45 dB）与静音环境声通透（损耗 0.88 dB）；M3a 启动前需由真人分别靠近 MIC1/MIC2 说话与边播边说（双讲）复核人声清晰度与 `AEC_NLP_LEVEL` 参数。

---

## 4. 全量资源预算实测与分区表定稿

同时链接 **ESP-SR 2.4.7（无 WakeNet/MultiNet 模型）+ Opus 2.5.0 + LVGL 9.5.0 + ThorVG + `lv_font_source_han_sans_sc_16_cjk` + LittleFS 1.22.3 + ST7305 + Protocol v1**：

- **固件体积**：`rlcd_deck.bin` = **`1,517,856 B`（`1,482.3 KiB`）**，仅占 4 MiB `ota_0` 分区的 **`36.2%`**，余量 **`2,676 KiB（63.8%）`**。
- **分区表结论（`firmware/partitions.csv` 定稿）**：4 MiB 双 OTA + 2 MiB LittleFS + 5 MiB `assets` 绰绰有余：
  - `nvs(24K)`、`otadata(8K)`、`phy_init(4K)`、`ota_0(4M)`、`ota_1(4M)`、`storage(2M, littlefs @ 0x820000)`、`assets(5M, spiffs @ 0xA20000)`。
- **运行时内存**：
  - 稳态空闲内部 RAM：**`215,827 B`**（最大连续块 `63,488 B`），全量并发压测峰值最低剩余 **`43,088 B`**（含 32 KiB 临时测试栈）。
  - 空闲 PSRAM：**`8,213,720 B`**（开启 384 KiB ThorVG 画布 + 120 KiB LVGL L8 缓冲期间仍余 **`7,829,716 B`**）。
- **Opus 16 kHz 单声道 20 ms（50 帧实测）**：
  - 平均编码字节 **`62 B`**（max `81 B`，约 `24.8 kbps`）；编码均值 **`5.91 ms`**（max `6.80 ms`），解码均值 **`0.93 ms`**（max `1.17 ms`）。
  - 内存占用：编码器 `60 B` 内部 RAM + `24,580 B` PSRAM；解码器 `24 B` 内部 RAM + `17,924 B` PSRAM。
  - **关键约束**：Xtensa 下 Opus 编码任务栈需 **≥ 24–32 KiB**（12 KiB 实测溢出）。
- **LittleFS 双槽原子缓存（2 MiB）**：首次清除旧固件 `xiaozhi` 遗留的 `0x820000` SPIFFS 残余后正常挂载（`2,097,152 B` 总容量，`8,192 B` 初始占用），原子读写回读校验与坏 CRC 保留旧版均通过。
- **LVGL 9.5 + ThorVG 复杂矢量表情并发音频（4 s 实测）**：
  - 全视口 `400×240`（无脏区裁剪）+ 8 颗旋转星粒 + 2 行中文字幕 + 16 kHz 全双工 I2S 并发运行：实测 **`23.29 FPS`**（94 帧 / 4,036 ms；渲染 `25.9 ms` + 打包 `13.2 ms` + SPI 等待 `3.6 ms`），期间 **205 帧音频 0 欠载 / 0 溢出**，无 `task_wdt` 告警。
  - **M3b 达标路径（≥ 25 FPS 目标）**：实测瓶颈为全 400×240 ARGB8888 PSRAM 读出与清空（384 KB/帧）。M3b 迁移 `BotEmotionLVGL` 时引入脏边界矩形裁剪（`tvg_canvas_set_viewport` 仅覆盖角色包围盒，参考 `esp32_vector_renderer.cpp`）预计可降至 ~20–24 ms/帧（35–45 FPS）。

---

## 5. 分项风险清单（供后续阶段跟踪）

| 风险项 | 现状与依据 | 应对策略 |
| --- | --- | --- |
| 旧固件残余覆盖 LittleFS 分区 | `0x820000` 曾被旧 `xiaozhi` SPIFFS 占用，非空保护拒绝自动格式化 | 首次刷机脚本/文档明确擦除 `storage` 分区；运行期坚持不自动格式化，读盘失败显示故障提示 |
| Opus 编码任务栈需求高 | 12 KiB 栈在 `esp_opus_enc_process` 溢出，32 KiB 稳定通过 | M3a 独立 Opus 编码任务固定 ≥ 28 KiB 栈（可置于 PSRAM 静态栈） |
| 全视口 ThorVG 帧率 `23.29 FPS` 略低于 M3b `25 FPS` 下限 | 无脏区裁剪时 384 KB PSRAM 打包耗时 `13.2 ms` | M3b 启用角色脏包围盒裁剪 + 局部 4×2 打包，并实测 30 分钟长跑复验 |
| 近端双讲人声未真人口语实测 | M0 已验证放音单讲 ERLE > 45 dB 与静音通透 0.88 dB | M3a 接入真实对话前补做真人近端 MIC1/MIC2 与双讲实测，微调 `AEC_NLP_LEVEL` |
| 离线中文字库子集覆盖度 | LVGL 9.5 内置 `source_han_sans_sc_16_cjk` 约 1,000 字，部分开发词汇缺字 | M1a PC 预览显式标注离线缺字，板端回退占位符；视实测需要于 M1a 扩充 1-bit Unifont GB2312 子集 |

**准入结论**：M0 全部硬性进入条件（可重复构建、USB 整帧正确显示、按键/心跳/音频并发、掉线恢复）均已通过真机实测，具备进入 **M1a** 交付条件。
