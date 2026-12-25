# M3a 验收与真机测试报告 · 手动唤醒、双向 Opus 与 MOSS-Live-1.1 接入

- **测试日期**：2026-12-23
- **固件版本**：`0.4.0-m3a`（ESP-IDF `6.1.0`，`rlcd_deck.bin` = `1,816,096 B` / `1,773.5 KiB`，4 MiB `ota_0` 分区剩余 `57%`）
- **目标硬件**：Waveshare ESP32-S3-RLCD-4.2（`COM3`，设备 ID `rlcd-xxxxxxxxxxxx`）
- **自动化验证脚本**：`npm run m3a:verify`（`companion/src/m3a/verify-m3a.ts`）
- **原始报告与预览图（`.gitignore` 排除）**：`captures/m3a_verify_report.json`、`captures/m3a_page2_moss_ascii.png`、`captures/m3a_page2_moss_card.png`

---

## 1. 交付能力概览

### 1.1 板端固件（`0.4.0-m3a`）
- **实时全双工语音引擎（`firmware/components/aec_audio/aec_audio.c`）**：
  - 原生 `16 kHz` 全双工 `I2S_NUM_0`（TX STD 2×32b 槽 → `ES8311` DAC，RX 4 槽 TDM 4×16b ← `ES7210` ADC），沿用 M0 实测槽序 `MIC1=slot0`、`MIC3(参考)=slot1`、`MIC2=slot2`、`MIC4=slot3`。
  - 集成 ESP-SR AFE **`MMR`**（双麦 + MIC3 硬件回采参考，`AEC_MODE_VOIP_HIGH_PERF`，支持 `AEC_NLP_LEVEL_NORMAL / AGGR / VERYAGGR` 动态配置）。
  - 独立 3 任务流水线：`voice_i2s`（16 ms 严格节拍 I2S 收发与 `afe->feed`）、`voice_up`（**28 KiB 栈**，`afe->fetch` → 320 采样 20 ms 组帧 → 24 kbps VOIP Opus 编码 → `AUDIO_UP`）、`voice_down`（16 KiB 栈，`AUDIO_DOWN` 解码至 128 KiB PSRAM 环形播放缓冲）。
  - **诚实播放进度与防迟到包**：按 I2S TX 硬件 DMA 实际消耗量扣除 512 采样（32 ms）管线滞后折算 16 kHz 时间轴，回报 `playback_progress` 与 `playback_done`（仅在队列与 DMA 均播空后触发）；`audio_stop` 或 `BOOT/KEY` 短按立即清队列、记录 `closed_streams` 拒收旧流迟到包，并回报精确 `played_samples`。
  - **功放与断线保护**：仅放音期间由 `voice_i2s` 独占拉高 `GPIO46 (PA_CTRL)`，静默尾段排空后自动静音拉低；USB 失联（> 1.5 s 心跳超时）或 `bye` 时立即停播、拉低 `PA_CTRL` 并切回离线 Skill 页。
- **LVGL 9.5 单色语音覆盖层（`firmware/components/local_ui/local_ui.c`）**：
  - 语音期间 LVGL 独占 ST7305（忽略 PC 推屏帧），以 ~10 Hz 渲染高对比度单色听/想/说/工具/错误/静音基础表情、侧边声强条、顶部状态栏与底部双行 Unifont CJK 字幕；未知 `show_expression` 名称自动回退 `neutral`。

### 1.2 PC 伴侣（`companion/src/voice/` + `CompanionApp` + Page 2 + 本地配置台）
- **双向 Opus 与重采样（`audio-codec.ts`）**：接入 `opusscript 0.1.1`（Emscripten libopus 1.4，16 kHz 单声道 20 ms 裸帧，与板端 `esp_opus_enc/dec` 逐帧互通），实现 7 阶低通 FIR `48 kHz → 16 kHz` 抗混叠降采样与 `24 kHz ↔ 16 kHz` 重采样。
- **精确播放进度映射（`playback-tracker.ts`）**：将云端 `(run_id, turn_id, chunk_id)` 映射到板端 `stream_id` 16 kHz 采样区间；仅在 `played_samples >= chunk.endSample16k` 且 `chunk_id` 非空时发 `playback.chunk.completed`；打断时先确认完整分片，再精确计算当前未完成队首分片的 `played_audio_ms` 回报 `playback.stopped`。
- **MOSS-Live-1.1 适配器（`moss-provider.ts`）**：严格按官方 `platform.moss.cn/docs/reference/moss-live/` 协议实现：`Authorization: Bearer <API Key>` 仅在 PC 握手头携带 → `attach_session` → `session_attached` → 可选 `change_voice` → `session.update`（注册 `show_expression` 前台同步工具）→ `media.configure`（协商 16/48 kHz `pcm16` 与 `playback:"client"`）→ `mic_state(true)` → 持续 16 kHz PCM16 上行、`response.audio.context` 与二进制音频配对、`call_id` 去重、`conversation.item.create → conversation.item.created → response.create(call_ids)`、正常挂断 `session.close` 等待 5 秒 `session.closed`、以及 HTTP 402 / `insufficient_credits` 识别。
- **MOSS 记账与补查（`moss-usage.ts`）**：MOSS API Key 仅存 Windows 系统凭证库（`rlcd-deck/moss-api-key`）；按 `session_id` 保存唯一累计快照，重复调用 `GET /v1/sessions/{session_id}/usage` 覆盖而非叠加（绝不重复累计）；`pending` 自动延迟重查，查询失败绝不记零；HTTP 402 锁止自动重试并在第 2 页与配置台告警；用量、估算费用（以账单为准）与钱包余额明确分栏。
- **语音状态机与生命周期（`voice-controller.ts`）**：支持 `idle / waking / listening / capturing / thinking / tool / speaking / cooldown / error`、4 秒限长内存唤醒缓冲、`show_expression` 白名单校验（越界回退 `neutral`，严禁触发终端操作）、20–30 秒可配空闲自动收尾（说话/播音/工具期间暂停计时）、挂断优先恢复原工作页并后台完成云端收尾、静音立即停采停播并阻断唤醒、以及休眠/关机安全收尾（恢复后不自动重连付费会话）。

---

## 2. 单元测试结果（模拟事件与协议边界）

执行 `npm run typecheck && npm run build && npm test`：**6/6 测试文件，28/28 用例全部通过**。

| 测试套件 | 结果 | 覆盖重点 |
| --- | --- | --- |
| `companion/tests/m3a-voice-and-moss.test.ts` | **5/5 PASS** | 16 kHz 20 ms Opus 互通与 48k→16k FIR 降采样；`PlaybackTracker` 分片确认/空 `chunk_id` 保护/精确部分毫秒打断；完整回环 MOSS-Live-1.1 握手（`Authorization` 头、顺序、`show_expression` 合法与非法回退、`call_id` 去重、48 kHz 下行重采样、插话 `playback.stopped`、正常 `session.close` 回执）；HTTP 402 阻止自动重试；回执缺失 `pending → confirmed` 补查且 3 次查询零重复累计、查询失败绝不记零；静音阻断与停播、建连超时恢复原页、USB 断链清理、Web API 401/403 CSRF 及密钥零回显 |
| 全仓回归（`protocol` / `skills-and-themes` / `web-security` / `m1b` / `m2`） | **23/23 PASS** | 零回归 |

---

## 3. 真机实测结果（ESP32-S3-RLCD-4.2，本地模拟 MOSS-Live-1.1 回环）

### 3.1 M0 `MMR` 与资源预算在全量 `0.4.0-m3a` 固件上的复验

| 测量项 | M3a 真机实测值 | 判定 |
| --- | --- | --- |
| 固件体积与分区余量 | `rlcd_deck.bin` = **`1,816,096 B`（`1,773.5 KiB`）**，4 MiB `ota_0` 剩余 **`2,378.5 KiB（57%）`** | **PASS** |
| 4 槽 TDM 与 MIC3 回采 | `detectedRefSlot = 1`，`refTracksPlayback = true`，`txUnderruns = 0`，`rxOverruns = 0` | **PASS** |
| ESP-SR AFE `MMR`（`NLP=AGGR`） | 连续两轮实测 ERLE = **`46.77 dB` / `34.37 dB`**，内部 RAM 增量 `71,968 B`，PSRAM 增量 `121,816 B`，**0 欠载 / 0 溢出** | **PASS** |
| ESP-SR AFE `MMR`（`NLP=NORMAL`） | 连续两轮实测 ERLE = **`45.64 dB` / `36.43 dB`**，**0 欠载 / 0 溢出** | **PASS** |
| Opus 16 kHz 20 ms 编解码 | 50 帧均通过：均值 **`62 B`**（max `81 B`），编码 **`5.88 ms`**（max `6.67 ms`），解码 **`0.91 ms`**（max `1.16 ms`） | **PASS** |
| ThorVG + 并发全双工 I2S 预算 | 3 秒实测 **`25.33 FPS`**（77 帧），并发 155 帧全双工音频 **0 欠载 / 0 溢出**，无 `task_wdt` | **PASS** |

### 3.2 真机端到端双向 Opus、播控、插话、异常与内存稳定性（`npm run m3a:verify`）

| 验收项 | 真机实测数据 | 判定 |
| --- | --- | --- |
| 本地唤醒 → 语音覆盖层首帧延迟 | 3 次真机测量 **`[36, 4, 4] ms`**（最大值 **`36 ms`**，远低于第 7.2 节 `< 150 ms` 目标） | **PASS** |
| 本地模拟回环服务端就绪延迟 | 3 次真机测量 `[114, 73, 67] ms`（真实公网云端就绪与首音待授权真服实测） | **PASS（模拟）** |
| 板端真实麦克风 Opus 上行 | 700 ms 内 PC 收到 **`32` 帧**板端实采 AFE `MMR` + Opus 包并无错解码为 16 kHz PCM | **PASS** |
| `show_expression` 合法与非法参数 | `"happy"` 实时切换板端 LVGL 表情；`"unknown_bad_expr"` 安全回退 `"neutral"`，未触发终端操作 | **PASS** |
| 真实 I2S 播放进度与完成回执 | 800 ms 48 kHz 下行音频经 FIR 降采样 + Opus 发送到板端，实测耗时 **`948 ms`** 播完，按实播进度发出 `playback.chunk.completed(["hw_k1","hw_k2"])` 与 `playback.completed` | **PASS** |
| **中途插话停播与防迟到包** | 2.0 s 回复在第 680 ms 收到 `response.audio.stop`：板端实播 **`8,704` 采样（`544 ms`）**，PC 先确认完整分片 `"b1"`（`400 ms`），再以 **`played_audio_ms = 144`** 回报 `playback.stopped`；随后故意注入 5 个旧流迟到包，板端 `late_packets_dropped = 5`（100% 拦截），132 个下行 Opus 包 **`0` 解码错**，会话保持在线 | **PASS** |
| 按键挂断与原页恢复 | `BOOT` 短按立即退出语音并恢复原工作页（第 2 页额度） | **PASS** |
| 空闲自动挂断与回执缺失补查 | 静音空闲超时自动收尾；丢失 `session.closed` 后自动经 `GET /v1/sessions/{id}/usage` 从 `pending` 补查至 `confirmed`（`6,100 ms`），第 3 次重复查询仍保持 `6,100 ms`（零重复累计） | **PASS** |
| HTTP 402 锁止与静音 | 402 后立即阻断后续自动重试；静音立即结束会话并拒绝再次唤醒 | **PASS** |
| **通话中 USB 突发断链恢复** | 播放中途不发 `bye` 直接强断串口，等待 2.2 s（> 1.5 s 心跳超时）后重连：`link_drops` 递增，`voice_mode=false`、`running=false`、`pa_enabled=false` | **PASS** |
| **4 轮语音前后板端内存稳定性** | 内部堆：`189,607 B`（前）→ `57,843 B`（通话中，最大连续块 `31,744 B`）→ **`189,523 B`**（后，最大连续块 `63,488 B`）；PSRAM：`8,213,720 B`（通话中 `7,918,328 B`）→ **`8,213,720 B`（0 B 泄漏）**；结束态 `PA_CTRL = false` | **PASS** |

---

## 4. 真实 MOSS-Live-1.1 连通性实测与保留待验项

### 4.1 真实 MOSS-Live-1.1 握手、格式协商、优雅挂断与用量补查实测（2026-12-23）

在用户配置真实 `MOSS_API_KEY`（Windows 用户环境变量）并授权仅测试连接（不进行语音对话）后，已针对官方真实服务完成一次最小计费连通性验证：

| 验证项 | 真实云端实测结果 | 判定 |
| --- | --- | --- |
| 握手与鉴权 | `wss://api.mosi.cn/v1/realtime?model=moss-live-1.1` 经 `Authorization: Bearer` 握手成功；`attach_session` → `session_attached`（`session_id = 3f0d33c6-72fa-4482-8f25-4c73f733103f`） | **PASS** |
| 工具注册与音频协商 | `session.update`（注册 `show_expression` 同步工具）返回 `error=""`；`media.configure` 成功协商原生 **`16000 Hz` 下行 / `16000 Hz` 上行 `pcm16`** 与 **`playback = "client"`**；端到端建连就绪耗时 **`548 ms`** | **PASS** |
| 优雅挂断与回执 | `mic_state(false)` + `session.close` 后 **`38 ms`** 内收到真实 `session.closed`（WebSocket `code=1000`），回执用量 `total_duration_ms = 396 ms`（估算费用 `¥0.0016`） | **PASS** |
| REST 用量核对 | 实调 `GET https://api.mosi.cn/v1/sessions/3f0d33c6-72fa-4482-8f25-4c73f733103f/usage` 返回 HTTP `200`、`usage_status = "confirmed"`、`total_duration_ms = 396 ms`，覆盖原快照零重复累计 | **PASS** |

### 4.2 保留的真人口语与实对话待验项

按 `DEVELOPMENT_PLAN.md §6` 与用户指示（实际对话稍后测试），以下项目显式保留待验，不以模拟结果冒充真实对话结论：

1. **真实 MOSS-Live-1.1 实际口语对话与插话验收**：
   - 真人语音触发 `show_expression`、多轮回复首字与扬声器首音 P50/P95、播音中途真人开口插话及下一轮上下文一致性复核。
2. **真人口语近端与双讲实测**：
   - 真人分别靠近 MIC1 / MIC2 说话及扬声器放音中途直接开口打断（双讲），复核人声清晰度与 `AEC_NLP_LEVEL`（`0=NORMAL` vs `1=AGGR`）最终默认档位选择。
