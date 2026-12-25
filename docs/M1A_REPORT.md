# M1a 验收与真机测试报告 · 可独立使用的 Skill 速查副屏

- **测试日期**：2026-12-23
- **固件版本**：`0.3.0-m1a`（`firmware/build/rlcd_deck.bin` = `1,209,104 B`，占 4 MiB `ota_0` 的 **`28.8%`**，余量 `2,985 KiB`）
- **目标硬件**：Waveshare ESP32-S3-RLCD-4.2（`COM3`，设备 ID `rlcd-xxxxxxxxxxxx`）
- **自动化验证脚本**：`npm run m1a:verify`（`companion/src/m1a/verify-m1a.ts`）
- **原始报告（`.gitignore` 排除）**：`captures/m1a_verify_report.json`、`captures/m1a_preview_ascii_p2.png`、`captures/m1a_preview_card_p1.png`

---

## 1. 交付能力核对

### 1.1 离线中文显示与字库升级

- 替换 M0 的 1,000 字内置 `source_han_sans_sc_16_cjk`，集成 **GNU Unifont 16.0.04 1-bit 子集（10,841 个 CJK 字符）**（`firmware/components/local_ui/fonts/rlcd_font_cjk_16.c`，SIL OFL 1.1，许可证留档于 `docs/licenses/`），ASCII 回退 `lv_font_montserrat_14`，缺失字形由 LVGL 占位框兜底。
- 同步生成 10,841 字精确字表 `protocol/fixtures/offline_glyphs.txt`，供 PC 配置台在 400×300 黑白预览时精确标注离线缺字（如实测生僻字 `龘`）。
- 相比 M0 全量预研镜像（`1,517,856 B`），切换至 1-bit Unifont 后镜像反而缩减 **`308 KiB`**，同时中文字库覆盖度提升约 10 倍。
- 板端所有 LVGL 初始化、渲染与刷新均隔离在 Core 1 独立 `lvgl_ui` 任务（`12 KiB` 栈），通过合并命令队列与 `usb_rx`（`8 KiB` 栈）、`btn_fsm`、`hb_wdog` 完全解耦，避免串口/定时器栈溢出。

### 1.2 PC 伴侣与本机安全配置台

- **只读多源扫描**：`companion/src/skills/scanner.ts` 只读扫描 `~/.agents/skills/*/SKILL.md`、`~/.codex/skills/`、`~/.claude/skills/`、`~/.claude/commands/`、`~/.pi/`、AGY 内置技能及用户自选目录，不执行任何文件或命令；解析 YAML `name`/`description` 并标注 `EXPLICIT OPT-IN`，按来源和路径保留同名项。本机实测安全发现 **145** 条技能。
- **双主题 400×300 渲染**：`companion/src/renderer/themes.ts` 实现 `ASCII 终端风` 与 `极简卡片风`，自动输出截断条目 ID 与离线缺字集合（通过 `/api/preview.png` 响应头 `X-Truncated-Count`、`X-Missing-Chars`、`X-Page-Info` 反馈至网页）。
- **本机配置台安全边界**：`companion/src/web/server.ts` 严格监听 `127.0.0.1`，一次性随机 bootstrap token 换取 `HttpOnly; SameSite=Strict` 会话 Cookie，所有写请求校验 `Host`、`Origin` 与 `X-CSRF-Token`，WebSocket 升级要求认证；`ui-html.ts` 全程使用 DOM `textContent` 渲染不可信扫描文本，防 XSS。

---

## 2. 单元与主机测试结果

| 测试套件 | 运行方式 | 结果 | 覆盖重点 |
| --- | --- | --- | --- |
| PC 伴侣 TypeScript 编译检查 | `npm run typecheck` | **PASS** | 严格类型检查无报错 |
| 协议 v1 跨端测试 | `companion/tests/protocol.test.ts` | **7/7 PASS** | CRC-16/32、PackBits、ST7305 映射、坏帧重同步 |
| Skill 扫描、存储与双主题测试 | `companion/tests/skills-and-themes.test.ts` | **4/4 PASS** | 只读扫描、同名保留、60 KiB 限制、ASCII/Card 截断与缺字标注 |
| 本机配置台安全测试 | `companion/tests/web-security.test.ts` | **1/1 PASS** | 未登录 401、非法 Host/Origin/CSRF 403、未认证 WS 拒绝、XSS 标记纯文本存储 |
| 固件主机 C 单元测试（MSVC `/W4 /WX`） | `firmware/tests/host_unit_tests.c` | **PASS** | `proto_v1.c` 共享向量 + `button_fsm.c` 单击/双击/0.8 s 长按/3 s 配网/10 s 恢复出厂与双键释放释放状态机 |

---

## 3. 真机实测结果（`npm run m1a:verify`）

所有自动化真机验收项一次通过（`allPassed: true`）：

| 验收项 | 实测数据与行为 | 判定 |
| --- | --- | --- |
| 本机只读扫描 | 发现 `145` 条真实技能，无文件执行或修改 | **PASS** |
| 绑定与首屏速度 | 握手 + `time_sync` + `mode_set(work)` + 首帧推屏 **`139.86 ms`**（远低于 3 s 阈值） | **PASS** |
| 双主题预览与缺字/截断 | ASCII / Card 双主题正常推屏；预览响应头准确检出生僻字 `missingChars: "龘"`、`truncCount: 2` | **PASS** |
| `skills_sync` 完整提交 | v2 清单（2 组、11 条中文、1,109 B、CRC-32 `2429079002`）1 块传输提交成功；立即重试命中 `alreadyUpToDate: true`（0 块重传） | **PASS** |
| 异常与容错注入 | 超 60 KiB 清单被拒（`oversizedRejected=true`）；重复块幂等不重复追加（`duplicateChunkIdempotent=true`）；坏 CRC 提交被拒且旧版 v2 完整保留（`badCrcRejectedAndOldPreserved=true`） | **PASS** |
| 离线翻页与切组 | `next_page` → `group=0, page=1`（共 2 页）；`next_group` → `group=1, page=0`（共 1 页），均持久化至板端 NVS `rlcd_ui` | **PASS** |
| 断链接管与冷重启持久化 | 静默断开触发 >1.5 s 心跳超时切入离线页，再经 `esptool hard-reset` 硬复位（无伴侣状态冷启动）后重连验证：`skillsVersion=2, crc32=2429079002, groupCount=2, totalItems=11, restoredGroup=1, restoredPage=0` | **PASS** |
| 恢复出厂清除验证 | 执行 `execute_factory_reset_storage()` 后板端 `skills_version=0, group_count=0`、用户 NVS 与 LittleFS 清单清空；PC 侧原始 `state.json` 未受影响；随后重新同步干净的多组中文测试清单并以 `bye` 留屏展示 | **PASS** |

---

## 4. 待人工现场核验项（未冒充自动通过）

以下物理交互与人眼视觉项需在真机屏幕前由人工确认：
1. **屏面观感**：肉眼检查四周边距、黑白极性、中文清晰度及切换主题时无撕裂、错帧与异常残影。
2. **实体双键手感**：实际按压板载 `KEY (GPIO18)` 与 `BOOT (GPIO0)` 验证短按、双击、0.8 s 长按切换主题、双键 3 s 配网提示与 10 s 恢复出厂（松手后才重启，不误入 ROM 下载模式）。
3. **仅 USB 供电物理拔插**：拔掉 Type-C 彻底断电后接入无伴侣供电口（如充电宝/电源适配器），肉眼确认离线 Skill 清单与上次分组/页码正常冷启动恢复。
