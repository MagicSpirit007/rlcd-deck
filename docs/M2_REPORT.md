# M2 验收与真机测试报告 · 伴侣托管的 `pi` / Shell 终端

- **测试日期**：2026-12-23
- **固件版本**：`0.3.1-m1b`（无需修改协议 v1，复用 PackBits 整帧通道）
- **目标硬件**：Waveshare ESP32-S3-RLCD-4.2（`COM3`，设备 ID `rlcd-xxxxxxxxxxxx`）
- **自动化验证脚本**：`npm run m2:verify`（`companion/src/m2/verify-m2.ts`）
- **原始报告与真机预览图（`.gitignore` 排除）**：`captures/m2_verify_report.json`、`captures/m2_tui_normal.png`、`captures/m2_tui_alt.png`、`captures/m2_tui_inverted.png`、`captures/m2_pi_real.png`

---

## 1. 交付能力概览

- **受控 PTY 托管（`companion/src/terminal/pty-manager.ts` / `types.ts`）**：
  - 使用 `node-pty 1.1.0` + `@xterm/headless 6.0.0` 托管 `pwsh` 与 `pi` 会话，支持启动、重启、停止、窗口尺寸切换（`small 64×19` / `medium 50×16` / `large 44×13`）、全局反色及本地配置台交互输入。
  - **环境变量白名单隔离（`buildSafePtyEnv`）**：严格剥离所有 API Key、网关密钥与会话令牌（`DEEPSEEK_API_KEY`、`MOSS_API_KEY`、`OPENAI_API_KEY`、`ANTIGRAVITY_CSRF_TOKEN`、`RLCD_DECK_*` 等），仅透传基础系统变量与 `TERM=xterm-256color`。
  - 退出伴侣时仅终止自身托管的 PTY 子进程，不影响系统其他终端窗口。
- **高对比 1-bit 单色栅格化器（`companion/src/renderer/terminal-renderer.ts`）**：
  - 复用单块离屏 `@napi-rs/canvas` 避免逐帧分配；按 `Consolas 14.5px ↔ 8px/cell` 精确对齐等宽栅格与双倍宽中文（`14px Microsoft YaHei`），组合字符（`café naïve`）与宽窄混排严格对齐。
  - 对 Unicode 框线字符（`U+2500..U+257F`，含单线 `┌─┬┐│└┴┘` 与双线 `╔═╗║╚╝`）采用 1 px 像素对齐矢量绘制，消除抗锯齿断点；支持单元格反色、全局反色及 `@xterm/headless` 备用屏（`ESC[?1049h/l`）自动切换与恢复。
- **第 4 页流控与默认只读安全边界**：
  - 短按 `KEY` 在四页间循环（`Skill → 额度 → 性能 → 终端 → Skill`）；离开终端页立即停止推屏，再进入时立即推送完整当前画面。
  - 默认 `bootPresetEnabled=false`，短按 `BOOT` 仅向上翻屏（到顶回到底部实时尾行），绝不向 PTY 写入字符；仅在认证后的本机配置台显式开启后，按服务端预设 ID 映射为固定序列，绝不接受设备提交的任意命令文本。双击 `BOOT`、旧 `link_id`/`mode_id`、重放 `event_id` 与未认证 HTTP 请求均严格拦截。

---

## 2. 单元测试结果（`npm test`）

| 测试套件 | 结果 | 覆盖重点 |
| --- | --- | --- |
| `npm run typecheck` | **PASS** | 全量 TypeScript 编译检查无报错 |
| `companion/tests/m2-terminal.test.ts` | **4/4 PASS** | 环境变量密钥过滤、中英文/组合字符/框线/反色/备用屏进入与恢复/字号缩放、默认只读翻屏/重放去重/双击忽略/旧 `mode_id` 拒绝/未认证 401、真实 `pwsh` 启动/显式预设触发/退出清理 |
| 全仓回归（`protocol` / `skills-and-themes` / `web-security` / `m1b` / `m2`） | **23/23 PASS** | 零回归 |

---

## 3. 真机 60 秒持续滚屏与 TUI 实测（`npm run m2:verify`）

所有 M2 真机指标一次通过（`allPassed: true`）：

| 验收项 | 实测数据与结论 | 判定 |
| --- | --- | --- |
| 固定 TUI 回放与视觉核验 | `m2_tui_normal.png`、`m2_tui_alt.png`、`m2_tui_inverted.png` 逐像素核验：中文双宽、组合字符 `café naïve`、单双线表格边框完全像素对齐，反色高亮清晰，退出备用屏完整恢复普通屏 | **PASS** |
| 真实 `pwsh` 托管 | 启动 `PID=22544`，实时回显 `PWSH_LIVE_中文输出_OK`，`medium ↔ small ↔ medium` 缩放正常，停止后进程彻底退出 | **PASS** |
| 真实 `pi` TUI 托管 | 启动 `PID=52560`，成功在备用屏（`TERM:PI ALT`）渲染完整 `pi` TUI 与底部状态栏（`m2_pi_real.png`），停止后进程彻底退出 | **PASS** |
| **60 秒持续滚屏（6×10 s 窗口）** | 共生成 2,330 行持续变化的中英文进度日志；板端实测 6 个独立 10 秒窗口不同画面 SPI 完成数分别为 **`394 / 384 / 384 / 394 / 380 / 393`**（最低单窗 **`380` 帧 ≥ 150 帧下限**），60 秒合计 **`2,329` 帧**，均值 **`38.82 FPS`**（逼近 40 FPS 优化目标），SPI DMA 峰值 `6.196 ms`，解码错误 `0`，心跳误断 `0` | **PASS** |
| 滚屏切页与离页停推 | 滚屏期间发送 `key_short` 立即切回 Skill 首页，且离页后继续写入终端输出不再触发任何 USB 推屏（`midScrollKeyToSkillAndStopPush=true`） | **PASS** |

- **带宽与增量协议结论**：基于现有协议 v1 整帧 PackBits，实测持续滚屏已稳定达到 **`38.82 FPS`**（每 10 秒窗口 ≥ `380` 帧，超过 M2 最低门槛 2.5 倍），**无需引入复杂增量帧协议**。
- **已知上游细节说明**：Windows ConPTY 模式下 `node-pty 1.1.0` 在 `kill()` 快速退出瞬间其辅助脚本 `conpty_console_list_agent` 偶发向 stderr 打印 `AttachConsole failed`，不影响 ConPTY 正常释放与子进程彻底终止（实测 `pwsh` / `pi` PID 均确认完全消失）。
- **后续复跑项**：按第 6 节约定，M3b 加入常驻 `sherpa-onnx-node` KWS 后需重跑本 60 秒持续滚屏测试。
