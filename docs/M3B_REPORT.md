# M3b 实测与验收报告 · 本地关键词唤醒与 39 态+10 特效完整表情

> **2026-12-24 变更说明**：按用户决策已从代码、本地配置台与测试中移除 OpenAI GPT-Realtime 适配器，实时语音统一仅使用 MOSS-Live-1.1；保留本报告中历史验证记录供溯源。

- **测试日期**：2026-12-23
- **固件版本**：`0.5.0-m3b`（ESP-IDF `v6.1.0`，`rlcd_deck.bin = 2,055,568 B ≈ 2,007.4 KiB`，占 4 MiB `ota_0` 分区 `49.0%`，余量 `51.0%`）
- **实机硬件**：Waveshare ESP32-S3-RLCD-4.2（`COM3`，设备 ID `rlcd-xxxxxxxxxxxx`，16 MiB Quad Flash + 8 MiB Octal PSRAM，ST7305 400×300 单色横屏，ES8311 + ES7210 4-slot TDM + NS4150B）
- **主机环境**：Windows x64，Node.js `v22.19.0`（ABI 127），`sherpa-onnx-node` + 锁定模型 `sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20` + `pinyin-pro 3.29.5`
- **自动化验证命令**：`npm run typecheck; npm run build; npm test`（7 文件 **33/33** 全通）与 `npm run m3b:verify`（**11/11** 真机核心检查项全通，原始数据见 `captures/m3b_verify_report.json`）

---

## 1. 交付范围与架构落地

| 模块 | 实现文件 | 核心能力 |
| --- | --- | --- |
| 本地 KWS 引擎 | [kws-engine.ts](../companion/src/voice/kws-engine.ts) | 锁定 `sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20`，内置 `phone+ppinyin` 中英词典编译与 OOV/空输入/不可发声字符校验；采用 `worker_threads` 独立线程原子热更新（主线程阻塞 `0 ms`，热更新失败保留原唤醒词与流不中断）与独立线程实时 CPU 计量 |
| 完整表情与双皮肤 | [rlcd_bot_emotion.cpp](../firmware/components/bot_emotion/rlcd_bot_emotion.cpp)、[local_ui.c](../firmware/components/local_ui/local_ui.c) | 迁入 `BotEmotionLVGL` C++17 核心引擎至 `firmware/components/bot_emotion/upstream/`，保留全部 **39 态 + 10 个一次性特效**，重构 `320×196` PSRAM ThorVG 单色高对比度视口（顶部 `y=0..27` 状态栏 + 底部 `y=224..299` 两行中文字幕零重叠），脏列 ST7305 打包（`1.84 ms/帧`）；实现可选单色 `kawaii` 皮肤（受 `0015/lvgl_kawaii_face` 启发，覆盖全部 39 态 + 10 特效） |
| OpenAI GPT-Realtime | [openai-provider.ts](../companion/src/voice/openai-provider.ts) | Windows 凭证管理器存储（`rlcd-deck/openai-api-key` + `OPENAI_API_KEY` 回退，永不回显），GA `type: "realtime"` 协议、16 kHz↔24 kHz 实时重采样、`show_expression({name, effect})` 39+10 工具闭环、生成中打断先 `response.cancel` 再按实播毫秒发 `conversation.item.truncate` |
| 双服务商互斥与待机 KWS | [voice-controller.ts](../companion/src/voice/voice-controller.ts)、[main.c](../firmware/main/main.c) | `switchProvider()` 强制先结束旧会话再切换（零双路并发推流）；待机时板端仅在未静音且开启 KWS 时通过 `voice_kws_standby` 发送 AEC MMR Opus 上行至 PC 本地 KWS（零云端连接），静音立即停上行并保留 `BOOT` 长按兜底 |
| 本地配置台扩展 | [server.ts](../companion/src/web/server.ts)、[ui-html.ts](../companion/src/web/ui-html.ts) | 新增 `POST /api/credentials/openai`、`POST /api/voice/kws`、`POST /api/voice/kws/validate`、`POST /api/voice/preview-expression`，全接口强制鉴权 + Origin/Host + CSRF 校验，纯 `textContent` 安全渲染 |

---

## 2. 本地关键词唤醒（KWS）三场景实测

基于锁定模型 `sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20` 官方测试音频（6 条正样本含 10 个中英关键词 + 3 条负样本 + 30 秒对应干扰底噪，负样本总计 `45.3 s`/场景）：

| 测试场景 | 预期命中 | 实际命中 | 漏唤醒率 | 负样本时长 | 误唤醒次数 | 误唤醒率（次/小时） | PC 单核 CPU 占用 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 安静（Quiet） | 10 | 10 | **0.0%** | 45.3 s | 0 | **0.00 / h** | **3.95%** |
| 办公噪声（12 dB SNR 合成混合） | 10 | 8 | **20.0%** | 45.3 s | 0 | **0.00 / h** | **4.29%** |
| 扬声器播报干扰（10 dB SNR 合成混合） | 10 | 9 | **10.0%** | 45.3 s | 0 | **0.00 / h** | **4.20%** |

- **词典校验与原子回滚（单测 + Web API 实测）**：10/10 官方中英关键词编译结果与 `test_wavs/keywords.txt` 逐字节一致；空输入、OOV 英文词（如 `ZXQWV`）、不可发声符号均在加载前拒绝并返回明确原因；强制注入坏模型目录导致原生加载异常时，原已生效唤醒词仍持续命中不降级。
- **待机零云连接与静音阻断（真机实测）**：开启待机 KWS 后持续运行 60 秒，`zeroCloudWhileIdle = true`（MOSS/OpenAI 均 0 连接、0 帧）；开启静音后 800 ms 窗口内板端 `AUDIO_UP` 立即降为 **0 包**，解除静音后立即恢复上行（`17` 包 / 400 ms）；禁用 KWS 后 `BOOT` 长按仍可正常唤醒。

---

## 3. 39 态 + 10 特效单色可读性、裁切与真机持续帧率

### 3.1 全目录真机遍历审计（ESP32-S3 实机渲染）

| 皮肤 | 状态校验 | 状态裁切 | 特效校验 | 特效裁切 | 最小状态黑像素 | 最小特效变化像素 | 内部 RAM 空闲 / 最大块 | PSRAM 空闲 |
| --- | :---: | :---: | :---: | :---: | ---: | ---: | ---: | ---: |
| `BotEmotionLVGL` | **39 / 39** | **0** | **10 / 10** | **0** | 364 px | 214 px | 176,519 B / 63,488 B | 7,389,036 B |
| `Kawaii` | **39 / 39** | **0** | **10 / 10** | **0** | 2,913 px | 390 px | 176,411 B / 63,488 B | 7,356,264 B |

已从真机帧缓冲抓取 5 张实拍 PNG（`captures/m3b_snap_{bot_celebrate_fireworks,bot_happy_hearts,bot_thinking_ripple,bot_shake_blush,kawaii_happy_sparkle}.png`）并完成肉眼核验：单色对比度锐利（黑脸白眼 + 彩色粒子双通道白芯黑边 + 腮红白芯黑描边）、无边界裁切、顶部状态栏与底部两行中文字幕无重叠且无缺字框。

### 3.2 并发全双工 I2S 音频下的持续动画帧率（目标 ≥ 250 帧 / 10 秒窗口）

| 皮肤 | 测试时长 | 实际不同帧 | 10 秒窗口帧数 | 平均帧率 | 平均渲染 / 打包 / SPI | 并发音频帧 | TX 欠载 / RX 溢出 | 内存前后变化（内部 / PSRAM） |
| --- | ---: | ---: | :---: | ---: | ---: | ---: | :---: | ---: |
| `BotEmotionLVGL` | 20,016 ms | 552 | **`[297, 255]`** | **27.58 FPS** | 30.59 / 1.84 / 3.65 ms | 1,004 | **0 / 0** | `-8 B` / `-84 B` |
| `Kawaii` | 10,017 ms | 306 | **`[306]`** | **30.55 FPS** | 21.50 / 7.41 / 3.63 ms | 504 | **0 / 0** | `-20 B` / `-768 B` |

---

## 4. M2 60 秒持续滚屏回归（开启常驻 KWS 并发）

在 ESP32-S3 持续执行 AEC MMR 录音 + 20 ms Opus 上行、PC 后台 `worker_threads` 持续运行 `sherpa-onnx-node` 本地关键词检测的同时，重跑 M2 60 秒终端连续滚屏压测（目标每 10 秒窗口 ≥ 150 帧）：

| 10 秒窗口 | 不同画面 SPI 完成数 | 累计待机 `AUDIO_UP` 包 | PC KWS 单核 CPU |
| :---: | ---: | ---: | ---: |
| 窗口 1（0–10 s） | **389** | 503 | 4.13% |
| 窗口 2（10–20 s） | **384** | 1,004 | 5.65% |
| 窗口 3（20–30 s） | **380** | 1,504 | 3.36% |
| 窗口 4（30–40 s） | **382** | 2,003 | 4.29% |
| 窗口 5（40–50 s） | **382** | 2,504 | 4.65% |
| 窗口 6（50–60 s） | **391** | 3,004 | 5.32% |
| **合计 / 均值** | **2,308 帧（38.47 FPS，最小窗口 380）** | **3,025 包（含静音测试）** | **3.36%–5.65%** |

- **并发零故障记录**：`rx_bad_headers = 0`、`rx_crc_errors = 0`、`tx_frames_dropped = 0`、`display.decode_errors = 0`、`link_drops = 0`、`audio.tx_underruns = 0`、`audio.rx_overruns = 0`、`lvgl_stack_hwm = 3,652 B`（26 KiB 内部栈余量充足）。

---

## 5. 双服务商真机回环对照（MOSS-Live-1.1 vs OpenAI GPT-Realtime）

| 验收维度 | MOSS-Live-1.1（真机回环 + M3a 云端握手） | OpenAI GPT-Realtime（真机回环） |
| --- | --- | --- |
| 本地覆盖层首帧延迟 | `4–36 ms`（M3a 实测，< 150 ms 目标） | **`4 ms`**（< 150 ms 目标） |
| 服务商就绪延迟 | 本地回环 `< 100 ms`；真实云端 `wss://api.mosi.cn` 握手实测 `548 ms`（见 [M3A_REPORT.md](M3A_REPORT.md) §4.1） | 本地回环 **`83 ms`**（真实云端待配置 `OPENAI_API_KEY`） |
| 真实板端 Opus 麦克风上行 | `16` 帧真实 Opus 解码后推入 MOSS 16 kHz 二进制帧 | **`22` 帧**真实 Opus 解码并重采样为 24 kHz PCM（`103,680 B`） |
| 切换服务商互斥 | 切至 OpenAI 前先收到 `session.close`；切换后 MOSS 收到 **0** 帧（零双路推流） | 独占接收后续麦克风流 |
| `show_expression` 39+10 工具 | `celebrate + sparkle` 生效；非法名回退 `neutral` | `orbit + hearts` 生效；非法名 `forbidden_cmd_xxx` 安全回退 `neutral` |
| 生成中插话打断 | M3a 实测确认完整分片 + 真实 `played_audio_ms` 并丢弃迟到包 | **`response.cancel` 严格先于 `conversation.item.truncate`**，实播截断 **`audio_end_ms = 656 ms`** |
| 异常掉线与多轮内存稳定性 | 4 轮通话后 PSRAM 零泄漏、`PA_CTRL=false` | 异常断链自动回到 `idle`、清空字幕、恢复 `terminal`；双服务商 + 双皮肤 3 轮交替后内部 RAM `178,763 -> 178,795 B`（最大块 `63,488 B` 不变）、PSRAM `7,126,500 -> 7,126,376 B`（`-124 B`）、`pa_enabled = false` |

---

## 6. 排查与修复记录

1. **内部 DRAM 预算优化**：`CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL` 从 `4096` 调为 `128`，使 `BotEmotionLVGL` 的 `ShapeCache` 与 ThorVG 缓冲优先分配在 8 MiB PSRAM，空载内部 DRAM 空闲从 ~30 KiB 恢复至 ~201 KiB（最大连续块 `88 KiB`，通话并发期间仍保持 `> 116 KiB` 空闲、`63 KiB` 最大块）。
2. **单色特效对比度与帧率平衡**：`sparkle`/`hearts`/`fireworks` 采用双通道白芯+黑边描边（最小特效变化从 `11 px` 提升至 `214 px`）；`SpinTrail`/`SpinCut` 多段丝带改用单通道实心黑底+白细边，使 `BotEmotionLVGL` 第二 10 秒窗口从 `244` 帧提升至 `255` 帧（双窗口均 ≥ 250）。
3. **KWS 热更新零阻塞主线程**：发现 `sherpa-onnx-node` 同步加载 ONNX 耗时 ~1.43 秒会触发 1.5 秒 USB 心跳超时，已将 KWS 热更新与待机推理移入独立 `worker_threads` 线程并缓存词典，热更新期间主线程零阻塞。
4. **`lvgl_ui` 任务栈深度修复**：实测复杂矢量表情峰值用栈约 `22.9 KiB`，超出原 20 KiB 栈引发唤醒复位；将 `3.2 KiB` 路径数组移至堆、同时将 `lvgl_ui` 内部栈扩至 `26 KiB`（因离线页面会查 `esp_littlefs_info`，需保持内部 DRAM 栈），复测剩余高水位 `3,652 B` 且零复位。

---

## 7. 待人工 / 真实云端补测项（未勾选保留）

- **真实声学环境人工口语 KWS 测试**：上述 3 场景使用锁定模型官方 WAV 与合成噪声/播报干扰混合完成，真实房间麦克风真人开口唤醒与扬声器实放干扰待人工现场复核。
- **30 分钟实时连续老化压测**：已完成多轮双服务商/双皮肤交替通话与 60 秒 KWS+终端并发滚屏零泄漏验证，完整 30 分钟连续跑机待长时挂机测试。
- **真实云端语音对话**：MOSS-Live-1.1 已完成真实握手与用量核对及多轮真实口语通话验证（OpenAI GPT-Realtime 已按用户决策移除）。
