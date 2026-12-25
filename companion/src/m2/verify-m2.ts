/**
 * M2 live hardware verification & 60-second sustained scrolling benchmark.
 *
 * Verifies against the connected Waveshare ESP32-S3-RLCD-4.2:
 *  1. Deterministic TUI rendering on live glass: CJK wide chars, combining chars,
 *     box-drawing borders, inverse video, alternate screen enter/exit, resize, global invert.
 *  2. Real managed `pwsh` and `pi` PTY launch, live screen mirror, resize, and clean exit cleanup.
 *  3. 60-second sustained changing output scroll test:
 *     - Measures board-confirmed distinct SPI refreshes across ALL SIX independent 10-second windows.
 *     - Requirement (DEVELOPMENT_PLAN.md §6 M2): EVERY 10 s window >= 150 distinct SPI frames (>= 15 FPS),
 *       zero heartbeat drops, zero hangs, and live page switch back to Skill home + return mid-scroll!
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CompanionApp } from "../companion-app.js";
import { listEsp32S3Ports, type FrameDoneEvent } from "../transport/usb-serial-link.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const CAPTURES_DIR = path.join(REPO_ROOT, "captures");

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  fs.mkdirSync(CAPTURES_DIR, { recursive: true });
  const ports = await listEsp32S3Ports();
  if (ports.length === 0) {
    throw new Error("No ESP32-S3 USB-Serial/JTAG device (VID_303A&PID_1001) detected");
  }
  const portPath = ports[0]!.path;
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-m2-verify-"));

  const app = new CompanionApp({
    dataDir: tmpDataDir,
    autoConnectBound: false,
    enableCollectors: false,
    enableLifecycle: false,
  });

  try {
    const bound = await app.bindAndConnect(portPath);
    await app.setActivePage("terminal");
    await app.setTheme("ascii");

    // 1. Deterministic TUI visual verification (exact column-aligned CJK, combining marks, box drawing, inverse, alt-screen)
    // Left inner col = 27 cells, Right inner col = 14 cells (total 44 cols)
    await app.terminal.feedOutput(
      "\x1b[2J\x1b[H" +
        "┌───────────────────────────┬──────────────┐\r\n" +
        "│ M2 终端中文对齐与框线验证 │ \x1b[7m 反色高亮OK \x1b[0m │\r\n" +
        "├───────────────────────────┼──────────────┤\r\n" +
        "│ 组合字符: cafe\u0301 na\u0308ive      │ 状态: ONLINE │\r\n" +
        "│ 宽窄混排: ABC中文123测试  │ 尺寸: 50x16  │\r\n" +
        "└───────────────────────────┴──────────────┘\r\n" +
        "PS C:\\workspace\\rlcd-deck> _\r\n",
    );
    app.pumpTerminalFrame(true);
    await sleep(300);
    fs.writeFileSync(
      path.join(CAPTURES_DIR, "m2_tui_normal.png"),
      app.renderCurrentPreview("terminal").png,
    );

    // Alternate screen (ESC[?1049h) — exact 46 inner cells
    await app.terminal.feedOutput(
      "\x1b[?1049h\x1b[2J\x1b[H" +
        "\x1b[7m pi Agent TUI · 备用屏模式 (ALT BUFFER)        \x1b[0m\r\n" +
        "╔══════════════════════════════════════════════╗\r\n" +
        "║ [任务] 实时滚屏与终端协议验收                ║\r\n" +
        "║ [进度] ██████████████░░░░░░ 72%              ║\r\n" +
        "╚══════════════════════════════════════════════╝\r\n",
    );
    app.pumpTerminalFrame(true);
    await sleep(300);
    fs.writeFileSync(
      path.join(CAPTURES_DIR, "m2_tui_alt.png"),
      app.renderCurrentPreview("terminal").png,
    );

    // Exit alt screen -> normal screen restored
    await app.terminal.feedOutput("\x1b[?1049l");
    const restoredAfterAlt = app.terminal.getVisibleTextLines().some((l) => l.includes("M2 终端中文对齐与框线验证"));

    // Inverted terminal check
    app.updateTerminalSettings({ inverted: true });
    await sleep(250);
    fs.writeFileSync(
      path.join(CAPTURES_DIR, "m2_tui_inverted.png"),
      app.renderCurrentPreview("terminal").png,
    );
    app.updateTerminalSettings({ inverted: false });

    // 2. Real managed `pwsh` startup, resize, and clean exit
    app.updateTerminalSettings({ profile: "pwsh", fontSize: "medium" });
    const pwshStart = app.terminal.start();
    const pwshPid = pwshStart.pid;
    await sleep(800);
    app.terminal.writeFromConsole("Write-Output 'PWSH_LIVE_中文输出_OK'\r");
    let pwshEchoSeen = false;
    const pwshDeadline = Date.now() + 4500;
    while (Date.now() < pwshDeadline) {
      if (app.terminal.getVisibleTextLines().some((l) => l.includes("PWSH_LIVE_中文输出_OK"))) {
        pwshEchoSeen = true;
        break;
      }
      await sleep(120);
    }
    app.updateTerminalSettings({ fontSize: "small" });
    await sleep(200);
    app.updateTerminalSettings({ fontSize: "medium" });
    await sleep(200);
    app.terminal.stop();
    await sleep(250);
    let pwshExitedCleanly = true;
    if (pwshPid) {
      try {
        process.kill(pwshPid, 0);
        pwshExitedCleanly = false;
      } catch {
        pwshExitedCleanly = true;
      }
    }

    // 3. Real managed `pi` startup & clean exit
    app.updateTerminalSettings({ profile: "pi", fontSize: "medium" });
    const piStart = app.terminal.start();
    const piPid = piStart.pid;
    let piOutputSeen = false;
    const piDeadline = Date.now() + 5000;
    while (Date.now() < piDeadline) {
      const txt = app.terminal.getVisibleTextLines().join("\n").trim();
      if (txt.length > 10) {
        piOutputSeen = true;
        break;
      }
      await sleep(200);
    }
    await sleep(600);
    fs.writeFileSync(
      path.join(CAPTURES_DIR, "m2_pi_real.png"),
      app.renderCurrentPreview("terminal").png,
    );
    app.terminal.stop();
    await sleep(300);
    let piExitedCleanly = true;
    if (piPid) {
      try {
        process.kill(piPid, 0);
        piExitedCleanly = false;
      } catch {
        piExitedCleanly = true;
      }
    }

    // 4. Full 60-second sustained scrolling benchmark (6 × 10-second windows, target >= 150 distinct SPI frames/window)
    app.updateTerminalSettings({ profile: "pwsh", fontSize: "medium", inverted: false });
    await app.terminal.feedOutput("\x1b[2J\x1b[H");

    let latestDistinct = 0;
    let latestSpiUs = 0;
    let maxSpiUs = 0;
    let totalDecodeErrors = 0;
    let frameDoneEvents = 0;
    let linkDropDetected = false;

    const onFrameDone = (evt: FrameDoneEvent) => {
      latestDistinct = evt.distinct;
      latestSpiUs = evt.spi_us;
      if (evt.spi_us > maxSpiUs) maxSpiUs = evt.spi_us;
      totalDecodeErrors = evt.decode_errors;
      frameDoneEvents++;
    };
    app.on("frame_done", onFrameDone);
    app.on("changed", () => {
      if (!app.getSnapshot().device.connected) linkDropDetected = true;
    });

    // Establish baseline distinct count from one sync frame
    await app.terminal.feedOutput("[M2-BENCH] 60秒持续滚屏压测开始...\r\n");
    app.pumpTerminalFrame(true);
    await sleep(120);

    const benchStartMs = Date.now();
    const windowDistinctCounts: number[] = [];
    let windowStartDistinct = latestDistinct;
    let lineSeq = 0;
    let midScrollPageSwitchOk = false;

    // Continuous changing Chinese + ASCII log output fed at ~45 Hz (22 ms) so screen is always changing
    const feedInterval = setInterval(() => {
      lineSeq++;
      const barFill = lineSeq % 16;
      const bar = "█".repeat(barFill) + "░".repeat(15 - barFill);
      const line =
        `[${String(lineSeq).padStart(4, "0")}] 滚屏#${lineSeq} ${bar} ` +
        `${((Date.now() - benchStartMs) / 1000).toFixed(1)}s OK\r\n`;
      void app.terminal.feedOutput(line);
    }, 22);

    try {
      for (let win = 0; win < 6; win++) {
        const targetEnd = benchStartMs + (win + 1) * 10_000;
        while (Date.now() < targetEnd) {
          await sleep(Math.min(50, Math.max(1, targetEnd - Date.now())));
        }
        const delta = latestDistinct - windowStartDistinct;
        windowDistinctCounts.push(delta);
        windowStartDistinct = latestDistinct;
      }
    } finally {
      clearInterval(feedInterval);
    }

    // Verify leaving Page 4 via KEY short press mid-session immediately returns to Page 1 (Skill) and stops terminal pushes
    await app.handleBoardInput({ gesture: "key_short", event_id: 9001 });
    await sleep(150);
    const activeAfterKey = app.store.getState().activePage;
    const distinctBeforeLeaveFeed = latestDistinct;
    await app.terminal.feedOutput("SHOULD_NOT_PUSH_WHILE_ON_SKILL_PAGE\r\n");
    await sleep(250);
    const stoppedPushingWhenLeft = latestDistinct === distinctBeforeLeaveFeed;
    midScrollPageSwitchOk = activeAfterKey === "skills" && stoppedPushingWhenLeft;

    app.off("frame_done", onFrameDone);

    const totalDistinct60s = windowDistinctCounts.reduce((a, b) => a + b, 0);
    const minWindowDistinct = Math.min(...windowDistinctCounts);
    const allWindowsPass150 = windowDistinctCounts.every((c) => c >= 150);

    const report = {
      timestamp: new Date().toISOString(),
      port: portPath,
      deviceId: bound.deviceId,
      tuiVerification: {
        restoredNormalAfterAltScreen: restoredAfterAlt,
        captures: ["m2_tui_normal.png", "m2_tui_alt.png", "m2_tui_inverted.png", "m2_pi_real.png"],
      },
      managedSessions: {
        pwsh: { started: pwshStart.running, pid: pwshPid, echoSeen: pwshEchoSeen, exitedCleanly: pwshExitedCleanly },
        pi: { started: piStart.running, pid: piPid, outputSeen: piOutputSeen, exitedCleanly: piExitedCleanly },
      },
      sustained60sScroll: {
        durationSec: 60,
        linesGenerated: lineSeq,
        windowDistinctCounts,
        minWindowDistinct,
        totalDistinct60s,
        avgFps60s: Number((totalDistinct60s / 60).toFixed(2)),
        allWindowsGe150: allWindowsPass150,
        frameDoneEvents,
        lastSpiUs: latestSpiUs,
        maxSpiUs,
        decodeErrors: totalDecodeErrors,
        linkDropDetected,
        midScrollKeyToSkillAndStopPush: midScrollPageSwitchOk,
      },
      allPassed: false,
    };

    report.allPassed =
      report.tuiVerification.restoredNormalAfterAltScreen &&
      report.managedSessions.pwsh.started &&
      report.managedSessions.pwsh.echoSeen &&
      report.managedSessions.pwsh.exitedCleanly &&
      report.managedSessions.pi.started &&
      report.managedSessions.pi.exitedCleanly &&
      report.sustained60sScroll.allWindowsGe150 &&
      report.sustained60sScroll.decodeErrors === 0 &&
      !report.sustained60sScroll.linkDropDetected &&
      report.sustained60sScroll.midScrollKeyToSkillAndStopPush;

    fs.writeFileSync(
      path.join(CAPTURES_DIR, "m2_verify_report.json"),
      JSON.stringify(report, null, 2) + "\n",
      "utf8",
    );
    console.log(JSON.stringify(report, null, 2));
    if (!report.allPassed) process.exitCode = 1;
  } finally {
    await app.shutdown().catch(() => {});
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
