# M4 扩展采集与 Windows 体验完善验收报告

> **2026-12-24 架构精简说明**：按用户决策，已从固件（升级为纯有线精简版 `0.7.0-usb`）与 PC 伴侣中彻底移除 Wi-Fi WSS/mDNS 备选链路与 MicroSD 诊断日志，统一保留纯 USB 有线连接 + 板载 Flash 离线模式、8 项 Harness、可选 JSONPath 余额/MOSS MCP 及 Windows 原生托盘/静默自启体验；下方保留早期历史实测记录供溯源。

- **日期**：2026-12-23
- **硬件**：Waveshare `ESP32-S3-RLCD-4.2`（`rlcd-xxxxxxxxxxxx`，16 MiB Quad Flash + 8 MiB Octal PSRAM，1-bit SDMMC 插槽实装 `SD64G` 60,891 MiB 存储卡，USB-Serial/JTAG `VID_303A&PID_1001`）
- **固件版本**：`0.6.0-m4`（ESP-IDF `6.1.0`，新增 `espressif/mdns 1.12.0`、`esp_https_server` TLS WSS 与 1-bit SDMMC 脱敏日志）
- **伴侣环境**：Windows x64，Node.js `v22.19.0`（ABI 127），TypeScript 5.8，Vitest 5.1.2

---

## 1. 固件资源预算与内存实测（真机）

| 指标 | 实测值 | 说明 |
| --- | ---: | --- |
| 应用镜像 `rlcd_deck.bin` | `0x2bbfa0` B（`2,799.9 KiB`） | 4 MiB `ota_0` 分区余量 `0x144060` B（**32% 空闲**） |
| Bootloader | `0x5820` B | 余量 `0x27e0` B（31% 空闲） |
| 待机（Wi-Fi 未启用）内部 DRAM | 空闲 `144,027 B`，最大连续块 `63,488 B` | PSRAM 空闲 `8,183,876 B` |
| Wi-Fi STA 启动后内部 DRAM | 空闲 `68,627 B`，最大连续块 `31,744 B` | PSRAM 空闲 `8,117,100 B`（`SPIRAM_TRY_ALLOCATE_WIFI_LWIP=y` + `MBEDTLS_EXTERNAL_MEM_ALLOC=y`） |
| `wifi_clear`（`esp_wifi_deinit`）后内部 DRAM | 空闲 `135,375 B`，最大连续块 `34,816 B` | 回收 `66,748 B` 内部 DRAM、PSRAM 回到 `8,183,056 B` |

> **工程备注**：Wi-Fi STA + lwIP 常驻约占用 ~75 KiB 内部 DRAM；未配网或清除 Wi-Fi 后通过 `esp_wifi_deinit()` 自动释放，保障 USB 模式与本地全双工语音/LVGL 充裕余量。

---

## 2. 真机实测结果（`npm run m4:verify`，10/10 通过）

运行脚本：`companion/src/m4/verify-m4.ts`（原始记录保存于 `captures/m4_verify_report.json`，按 `.gitignore` 排除）。

### 2.1 固件能力与协议扩展

- 握手通告全部 M4 能力：`["wifi_wss", "mdns", "single_link_arb", "sd_logger_1bit"]`（与既有 13 项能力共计 17 项）。
- 固件新增 `wifi_config`、`wifi_status`、`wifi_clear`、`pair_confirm`、`m4_sd_test`、`m4_link_arb_test` 控制指令；保留 3–10 秒 `KEY+BOOT` 物理配对窗口（生成 6 位配对码、60 秒有效、不清空 LittleFS Skill 缓存），10 秒长按恢复出厂同时清除 `rlcd_wifi` NVS 且不格式化 SD 卡。

### 2.2 1-bit SDMMC MicroSD 脱敏日志（实装 `SD64G` 真机实测）

- **引脚与挂载**：严格固定 1-bit SDMMC（`CLK=GPIO38`、`CMD=GPIO21`、`D0=GPIO39`、`width=1`、`20 MHz`），强制 `format_if_mount_failed = false`（永不自动格式化）。
- **真机 `m4_sd_test` 结果**：
  - 挂载成功：`card_name = "SD64G"`，`total_mb = 60891`，`free_mb = 60890`，`never_formatted = true`，`last_err = 0`。
  - 脱敏校验（`sanitizer_redacted_all = true`）：`Authorization: Bearer <jwt>`、`api_key=sk-...`、`password=...`、`pair_secret=...` 全部脱敏为 `[REDACTED]`，磁盘文件零明文残留。
  - 有界轮转上限（`rotation_enforced_cap = true`）：2 份轮转文件总计硬上限（生产 `256 KiB × 2 = 512 KiB`；隔离测试子目录单文件 `1,024 B` 压测 40 行触发 `rotations = 2`，`observed_max_bytes = 1,940 B <= 2,048 B`，测后清理测试目录）。
  - 模拟满卡降级（`full_cap_graceful = true`）：低剩余空间阈值保护命中后优雅丢弃并递增 `dropped_lines`，0 重启、0 崩溃。
  - 卸载/重挂恢复（`unmount_remount_ok = true`）：卸载态写入安全丢弃，随后按 `format_if_mount_failed = false` 无损重新挂载成功。

### 2.3 板端 Wi-Fi 配网、跨端密码学一致性与链路仲裁（真机实测）

- **USB 安全配网**：伴侣生成独立设备自签 ECDSA P-256 证书/私钥与 32 字节 `pair_secret`，通过 USB 下发至 NVS `rlcd_wifi` 命名空间。
- **X.509 DER SHA-256 证书指纹一致性**：板端解析 PEM 证书为 DER 后计算 SHA-256，与伴侣 `X509Certificate.raw` 指纹及 mDNS `cert_fp` **字节级一致**（`certSha256ParityOk = true`，示例实测 `7f22e8925682ca8c...`）。
- **RFC 2104 HMAC-SHA256 跨端一致性**：板端基于 ESP-IDF 6.1 / MbedTLS 4.0 公共 `mbedtls_md` 实现 HMAC-SHA256，与 Node.js `crypto.createHmac("sha256", ...)` 实测 **100% 字节一致**（`hmacParityOk = true`）。
- **物理配对窗口与防暴力校验**：`m4_link_arb_test` 实测 `physical_pairing_window_ok = true`、`bad_pair_code_rejected = true`、`usb_active_priority = true`。
- **不可达 AP 故障韧性**：向板端下发不存在的测试 SSID `__rlcd_m4_nonexistent_ap__` 后静置 2.5 秒，`connect_failures = 1`，USB 控制面零掉线、LittleFS Skill 缓存版本与 CRC32 完全保留（`skillsPreserved = true`），随后 `wifi_clear` 彻底清除测试配置并回收 DRAM。

---

## 3. 本地 TLS WSS、扩展采集器与 Windows 原生体验（自动化 + 真 Win32 API 实测）

### 3.1 单一活动链路仲裁与 TLS WSS 双向鉴权

- 本地自签 TLS WSS（与板端完全同构的证书 SHA-256 钉扎 + 双向 HMAC-SHA256 握手）验证：
  - 未配对或错误 `pair_secret` 连接被拒绝（`unpairedRejected = true`，`wssAuthRejects = 1`）。
  - 有效配对 WSS 握手成功，但当前已连接绑定 USB 时严格维持 `USB > 已鉴权 Wi-Fi > 离线` 优先级（`usbKeptPriority = true`）。
- 单元/集成测试（`tests/m4-wifi-collectors-windows-sd.test.ts`）完整验证：
  - USB 抢占已连接的 Wi-Fi、同一按键仅投递 1 次（0 重复触发）、USB 断开后自动切换已鉴权 Wi-Fi 且重置会话避免旧语音重播、Web API 强制认证与 CSRF 保护且绝不回显 Wi-Fi 密码或 `pair_secret`。

### 3.2 8 项 Harness、可配置 JSONPath 余额与可选 MOSS MCP

- **8 项 Harness 全部在线采集**：原有 5 项（AGY、Codex、Claude Code、DSH、Pi）+ 新增 3 项（`OpenCode`、`Cursor`、`Windsurf`），第 2 页同步渲染。
- **可配置 JSONPath 余额适配器**（`collectors/balances/jsonpath-balance.ts`）：
  - 仅允许受控子集语法（零 `eval` / `Function`），强制 `https://` 或 `127.0.0.1`/`localhost` 目标，禁用跨源重定向（`redirect: "error"`），凭证按 `urlOrigin` 绑定在 `SecretStore` 中。
  - 实测 `$.wallets[?(@.currency=='CNY')].balance` 提取 `"99.95"`（`CNY`），失败/超时/非授权 URL 严格隔离，不影响其余采集器。
- **独立 MOSS MCP 账户查询**（`collectors/balances/moss-mcp.ts`）：
  - 使用独立授权凭证槽位 `moss-mcp-token`（与实时语音 `moss-api-key` 隔离），未授权时明确返回 `not_authorized`；授权后通过 JSON-RPC `tools/call (get_usage)` 独立展示账户余额，与语音会话用量互不混淆。

### 3.3 Windows 原生体验与 M1b 零弹窗进程树回归

- **单实例互斥锁**（`CreateMutexW`）：首实例获取成功，重复启动秒级检出 `alreadyRunning = true`（`singleInstOk = true`）。
- **静默开机自启**（`advapi32.dll` 写 `HKCU\...\Run` + 隐藏窗口 `.vbs` 启动器）：在隔离测试注册表键实测启用（`wscript.exe` 无黑窗命令）与清理还原均通过（`autoStartOk = true`）。
- **系统托盘**（`Shell_NotifyIconW` 复用隐藏顶层 HWND 消息泵）：托盘图标挂载成功（`trayActive = true`），发送 `WM_COMMAND(TRAY_CMD_MUTE)` 实时切换静音状态验证通过（`trayMuteToggled = true`），右键菜单支持“打开本地配置台 / 静音切换 / 退出伴侣”。
- **休眠/唤醒恢复**：真 Win32 `WM_POWERBROADCAST(PBT_APMSUSPEND → PBT_APMRESUMEAUTOMATIC)` 暂停采集并 cleanly 恢复（`pausedOnSuspend = true`、`resumedCleanly = true`）。
- **M1b 进程审计回归（50 ms 连续 `CreateToolhelp32Snapshot` 子进程树采样）**：
  - `rlcd-deck` 自身及全部子进程树：`forbiddenNvidiaSmiSpawns = 0`、`forbiddenWmicSpawns = 0`（受控子进程仅 `codex.exe` / `esbuild.exe` / `conhost.exe`）。
  - *宿主机观测备注*：同一时间窗在宿主机其他无关进程树中捕获到旧版 `synareporter.exe`（PID `31592`）持续每秒拉起 `nvidia-smi.exe`（5 次）；该观测反证了审计器灵敏度，同时确认 `rlcd-deck` 伴侣自身严格零触发。

---

## 4. 全套回归单测汇总

`npm run typecheck; npm run build; npm test`（Vitest）：**8/8 测试文件、37/37 用例全部通过**（含 M0、M1a、M1b、M2、M3a、M3b、M4 与 Web 安全边界回归）。

---

## 5. 仍需真实局域网 / 物理人工环境复核的待验项

以下场景受限于本轮未输入用户家庭真实 Wi-Fi 凭证、USB 同时供电及未提权环境，未作“已验证”宣称，留待人工联调复核：

1. **真实局域网 Wi-Fi 实连与拔线切换**：在 Web 控制台输入真实路由器 2.4 GHz SSID/密码并完成 USB 配网后，于电池供电下物理拔掉 USB 线，验证 mDNS `_rlcd-deck._tcp` 发现、真机 `esp_https_server` WSS 实连、按键/语音链路切换及插回 USB 瞬间抢占回归。
2. **MicroSD 物理插拔与无卡/损坏卡启动**：实际弹出 `SD64G` 无卡冷启动与插回未格式化/异构分区卡复核（代码路径已强制 `format_if_mount_failed = false` 且完成软件卸载/重挂实测）。
3. **管理员 4688 / Sysmon 真实系统睡眠回归**：在管理员开启 Windows 4688 或 Sysmon Event 1 后，执行真实 Windows 睡眠/唤醒与注销/开机自启复核（建议届时停用宿主机旧版 `synareporter.exe` 以免干扰）。
