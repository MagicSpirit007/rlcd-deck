# M1b 验收与真机测试报告 · 状态、额度与零弹窗 Windows 监控

- **测试日期**：2026-12-23
- **固件版本**：`0.3.1-m1b`（`firmware/build/rlcd_deck.bin` = `1,210,224 B`，占 4 MiB `ota_0` 的 **`28.9%`**）
- **目标硬件**：Waveshare ESP32-S3-RLCD-4.2（`COM3`，设备 ID `rlcd-xxxxxxxxxxxx`）
- **自动化验证脚本**：`npm run m1b:verify`（`companion/src/m1b/verify-m1b.ts`）
- **原始报告与预览图（`.gitignore` 排除）**：`captures/m1b_verify_report.json`、`captures/m1b_page2_quotas_ascii.png`、`captures/m1b_page2_quotas_card.png`、`captures/m1b_page3_perf_ascii.png`、`captures/m1b_page3_perf_card.png`

---

## 1. 交付能力概览

### 1.1 零弹窗进程内 Windows 监控与系统凭证库（`win32-native.ts` / `system-nvml.ts`）

- **GPU**：通过 `koffi` 进程内直接加载 `nvml.dll`（`nvmlInit_v2` / `nvmlDeviceGetUtilizationRates` / `nvmlDeviceGetTemperature` / `nvmlDeviceGetMemoryInfo`），**零次调用 `nvidia-smi.exe`**；无驱动或故障时自动降级为 `GPU: 不可用`，不影响其余指标与页面。
- **CPU / RAM / 磁盘 / 网络 / 进程枚举**：全部采用纯进程内 API（Node `os.cpus()`、`kernel32.dll GlobalMemoryStatusEx`、`fs.statfsSync`、`iphlpapi.dll GetIfTable2` 64 位网卡计数、`kernel32.dll CreateToolhelp32Snapshot` 进程遍历），**零次调用 `wmic.exe`、`tasklist.exe` 或 `powershell.exe`**。
- **第三方 API 凭证**：通过 `advapi32.dll CredWriteW / CredReadW / CredDeleteW` 加密写入 Windows 系统凭证管理器（`rlcd-deck/deepseek-api-key`），绝不落盘明文 `state.json`，绝不下发至 ESP32 或回显给浏览器。

### 1.2 五个 Harness 与额度/余额采集（独立超时、缓存与退避）

- **AGY（`harnesses/agy.ts`）**：扫描 `~/.gemini/antigravity/daemon/hub_*.json` 存活进程并经回环调用 `RetrieveUserQuotaSummary`，仅检查 `transcript.jsonl` 修改时间判断活跃度，绝不读取或转发对话正文与 CSRF 令牌。
- **Codex（`harnesses/codex.ts`）**：受控常驻单个 `codex.exe app-server --stdio`（`windowsHide: true`）读取 `account/read`、`account/rateLimits/read` 并订阅服务端推送 `account/rateLimits/updated`，不再每次轮询拉起新进程；生命周期状态采用 Node 22 内置 `node:sqlite` 只读模式查询，绝不读取消息正文；切换账号或登出时立即清空缓存额度；暂停/休眠/退出时干净终止该受控子进程。
- **Claude Code / DSH / Pi（`harnesses/local-harnesses.ts`）**：各自独立探测本地目录、认证存在性、回环 `/state`（DSH 可选）与活跃会话元数据，互不阻塞。
- **DeepSeek 官方余额（`balances/deepseek.ts`）**：`GET https://api.deepseek.com/user/balance`，严格区分 `not_configured`、`login_required`、零余额（`status="ok"` 展示 `0.00`）、空 `balance_infos`、多币种（`CNY` / `USD`）、`stale` 缓存与 `unavailable`。
- **MOSS 占位**：在 M3a 接入前显式展示 `未接入 (M3a)`。

### 1.3 双主题第 2/3 页、按变化推屏与板端温补

- `companion/src/renderer/pages.ts` 实现第 2 页（Harness 状态灯、AGY 周期额度、Codex 限额、DeepSeek 余额、MOSS 占位）与第 3 页（PC 性能、网卡趋势图、SHTC3 温湿度、PCF85063 时钟、板端电池未知状态）的 ASCII 与极简卡片双主题 400×300 单色渲染。
- 短按 `KEY` 在已交付工作页之间循环（`Skill → 额度 → 性能 → Skill`），长按 `KEY` 在任意页切换双主题；动态页通过整帧 CRC-32 比对实现按变化刷新，不重复发送相同帧。
- 固件 `0.3.1-m1b` 新增 `sensor_config` 控制命令，将可配置 SHTC3 温度偏置（`−15.0 ~ +15.0 °C`）持久化于 NVS `rlcd_cfg`，并在 5 秒 `telemetry` 中上报 `temp_raw_c`、`temp_c`、`shtc3_offset_c`、`rtc_valid`、`rtc_time`、`bat_presence_unknown`。

### 1.4 Windows 会话与电源生命周期（`lifecycle/windows-lifecycle.ts`）

- 在独立 `worker_threads` 线程创建隐藏顶级 Win32 窗口（非 `HWND_MESSAGE`，确保接收系统广播）监听 `WM_QUERYENDSESSION`、`WM_ENDSESSION`（确认退出 / 取消关机）与 `WM_POWERBROADCAST`（休眠 / 恢复），并结合 libuv `SetConsoleCtrlHandler` 信号处理：
  - `WM_QUERYENDSESSION` 立即返回 `1` 并暂停采集与重连；
  - `WM_ENDSESSION(0)` 取消关机后仅恢复**一套**采集任务（零重复定时器）；
  - `PBT_APMSUSPEND` 暂停采集、终止受控 `codex app-server` 并优雅释放串口；
  - `PBT_APMRESUMEAUTOMATIC` 合并重复唤醒事件，恢复单套采集并重新枚举 USB 握手，不自动重启付费会话。

---

## 2. 单元测试与模拟故障结果

| 测试套件 | 结果 | 覆盖重点 |
| --- | --- | --- |
| `npm run typecheck` | **PASS** | 全量 TypeScript 严格类型检查无报错 |
| `companion/tests/protocol.test.ts` | **7/7 PASS** | 协议 v1 跨端回归 |
| `companion/tests/skills-and-themes.test.ts` | **4/4 PASS** | Skill 扫描、存储、双主题回归 |
| `companion/tests/web-security.test.ts` | **1/1 PASS** | 本机配置台安全边界回归 |
| `companion/tests/m1b-collectors-and-lifecycle.test.ts` | **7/7 PASS** | 5 个 Harness 全状态机与故障隔离、DeepSeek 零余额/多币种/空列表/换 Key 清缓存、无 NVIDIA 驱动降级、真实 Win32 隐藏窗口消息收发与单套采集器防重入、第 2/3 页双主题及传感器故障渲染 |
| `firmware/tests/host_unit_tests.c` | **PASS** | 固件协议与双键状态机主机测试回归 |

---

## 3. 真机与本机实测结果（`npm run m1b:verify`）

所有自动化真机与本机测试一次通过（`allPassed: true`）：

| 验收项 | 实测数据与结果 | 判定 |
| --- | --- | --- |
| 本机 5 Harness 实时采集 | `AGY: active (agy_ls)`、`Codex: idle (codex_process)`、`Claude: idle`、`DSH: idle`、`Pi: idle` | **PASS** |
| 实时额度与余额 | AGY `Gemini 5h 13.1% / Wk 78.1%`、`Claude/GPT 100%/100%`；Codex `5h 94% / Wk 58%`（二次轮询复用同一常驻 `codex app-server` PID）；DeepSeek `status: ok`（实测返回 `CNY` 余额）；MOSS 显示 `未接入 (M3a)` | **PASS** |
| 进程内系统与 NVML 监控 | `CPU 28.5%`、`RAM 59%`、`Disk C: 64%`、`NVIDIA GeForce RTX 4060 Laptop GPU (32%, 50°C, VRAM 23%)`、`Net ↓9.6 KB/s ↑8.4 KB/s` | **PASS** |
| 板端传感器、温补与 RTC | `time_sync` 后 `rtc_valid=true` (`2026-12-23T19:55:52`)；设 `shtc3_offset_c = -2.5°C` 实测 `temp_raw_c=21.91°C → temp_c=19.41°C`，恢复 `0.0°C` 后读回 `21.94°C`；USB 供电下准确标记 `bat_presence_unknown=true` (`4155 mV`) | **PASS** |
| 第 2/3 页双主题推屏 | ASCII 与卡片双主题均成功推至真机并保存 400×300 PNG 预览，经人工/视觉核验无重叠、无裁切错位 | **PASS** |
| 真 Win32 隐藏窗口消息闭环 | 窗口 `HWND=0x780e32` 实收 `SendMessageTimeoutW`：`WM_QUERYENDSESSION` 返回 `1` 且定时器归 `0`、受控 `codex.exe` 终止；`WM_ENDSESSION(0)` 恢复精确 `7` 个定时器；`PBT_APMSUSPEND` 断口停采；`PBT_APMRESUMEAUTOMATIC` 恢复精确 `7` 个定时器并自动重连 USB 握手成功 | **PASS** |
| 零弹窗子进程树审计（非提权） | 全程 50 ms `CreateToolhelp32Snapshot` 子进程树采样：**`nvidia-smi.exe = 0`、`wmic.exe = 0`**，无 `0xc0000142` 弹窗，仅见受控 `codex.exe`（休眠/暂停即退出）及 `tsx` 自身 `esbuild.exe` | **PASS** |

---

## 4. 待管理员/人工现场复核项（未冒充自动通过）

1. **Windows 4688 / Sysmon 事件 1 系统级审计**：当前执行会话未提权，检查本机未安装 Sysmon 且 Security 4688 当前无审计记录（`auditpol` 返回 `0x522` 需管理员权限）。如需做 OS 级全过程留证，可在管理员 PowerShell 中运行：
   ```powershell
   auditpol /set /subcategory:"{0CCE922B-69AE-11D9-BED3-505054503030}" /success:enable /failure:enable
   ```
   先用一条可识别正常进程确认 4688 入库，再启动伴侣并执行真实系统注销、取消关机与休眠唤醒复核。
2. **真机物理拔网线与实体 KEY 键循环切页**：已通过单元/模拟断网和代码路径验证，建议在屏幕前实按实体 `KEY` 验证 `Skill → 额度 → 性能 → Skill` 肉眼观感。
