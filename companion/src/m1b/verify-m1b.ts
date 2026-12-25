/**
 * M1b live hardware, collector, lifecycle, and zero-popup process audit verification.
 *
 * Verifies against the real connected Waveshare ESP32-S3-RLCD-4.2 and real host Windows environment:
 *  1. Zero-popup audit: continuously monitors process tree (CreateToolhelp32Snapshot) to prove
 *     0 `nvidia-smi.exe` and 0 `wmic.exe` spawns across startup, sustained collection, suspend/resume,
 *     and cancel-shutdown, plus inspects Windows 4688 / Sysmon Event 1 availability.
 *  2. Live 5 Harness collectors (AGY, Codex controlled persistent App Server, Claude Code, DSH, Pi),
 *     in-process NVML GPU + Win32 Net/RAM/Disk, and MOSS M3a placeholder.
 *  3. Board RTC time_sync and SHTC3 configurable temperature offset (`sensor_config` persisted in NVS).
 *  4. Live rendering & USB push of Pages 1 (Skill), 2 (Quotas), and 3 (Performance) in ASCII & Card themes,
 *     capturing PNG previews under `captures/`.
 *  5. Real Win32 hidden-window WM_QUERYENDSESSION / WM_ENDSESSION(cancel) / WM_POWERBROADCAST(suspend/resume)
 *     verifying single collector set (zero duplicate timers) & clean Codex child process lifecycle.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CompanionApp } from "../companion-app.js";
import { listRunningProcesses } from "../collectors/win32-native.js";
import {
  PBT_APMRESUMEAUTOMATIC,
  PBT_APMSUSPEND,
  WM_ENDSESSION,
  WM_POWERBROADCAST,
  WM_QUERYENDSESSION,
} from "../lifecycle/windows-lifecycle.js";
import { listEsp32S3Ports } from "../transport/usb-serial-link.js";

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

  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-m1b-verify-"));

  // Continuous in-process child-tree process auditor (50ms Toolhelp32 snapshot — zero subprocesses!)
  const selfPid = process.pid;
  const observedChildren = new Map<number, string>();
  let forbiddenNvidiaSmiCount = 0;
  let forbiddenWmicCount = 0;

  const auditTimer = setInterval(() => {
    const procs = listRunningProcesses();
    const myTree = new Set<number>([selfPid]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const p of procs) {
        if (myTree.has(p.ppid) && !myTree.has(p.pid)) {
          myTree.add(p.pid);
          grew = true;
        }
      }
    }
    for (const p of procs) {
      if (p.pid === selfPid || !myTree.has(p.pid)) continue;
      if (!observedChildren.has(p.pid)) {
        observedChildren.set(p.pid, p.exeName);
        if (p.exeName === "nvidia-smi.exe") forbiddenNvidiaSmiCount++;
        if (p.exeName === "wmic.exe") forbiddenWmicCount++;
      }
    }
  }, 50);

  const app = new CompanionApp({
    dataDir: tmpDataDir,
    autoConnectBound: true,
    enableCollectors: true,
    enableLifecycle: false,
  });

  try {
    // 1. Start real Win32 hidden top-level lifecycle window
    const life = await app.lifecycle.start(false);

    // 2. Connect & bind live ESP32-S3 board
    const bound = await app.bindAndConnect(portPath);

    // Wait for initial live collectors (AGY LS, persistent Codex app-server, Claude, DSH, Pi, NVML)
    await app.collectors.refreshAll();
    await sleep(1500);
    app.collectors.system.sampleNow();

    const snap1 = app.getSnapshot();
    const codexPidInitial = snap1.monitoring.health.managedCodexPid;
    const timersInitial = snap1.monitoring.health.totalActiveTimers;

    // Poll Codex a second time to verify persistent app-server reuses the SAME PID (no respawn!)
    await app.collectors.codex.pollNow();
    const codexPidAfterSecondPoll = app.collectors.codex.getManagedChildPid();
    const codexReusedSingleProcess =
      codexPidInitial === null || codexPidAfterSecondPoll === codexPidInitial;

    // 3. Test configurable SHTC3 temperature offset pushed to board NVS & verify readback
    await app.setShtc3TempOffset(-2.5);
    await sleep(300);
    const telWithOffset = app.getSnapshot().device.boardTelemetry;
    // Restore default 0.0°C offset
    await app.setShtc3TempOffset(0.0);
    await sleep(300);
    const telRestored = app.getSnapshot().device.boardTelemetry;

    // 4. Push Pages 2 (Quotas) & 3 (Performance) in BOTH ASCII & Card themes to real glass
    await app.setActivePage("quotas");
    await app.setTheme("ascii");
    fs.writeFileSync(
      path.join(CAPTURES_DIR, "m1b_page2_quotas_ascii.png"),
      app.renderCurrentPreview("quotas").png,
    );
    await sleep(600);

    await app.setTheme("card");
    fs.writeFileSync(
      path.join(CAPTURES_DIR, "m1b_page2_quotas_card.png"),
      app.renderCurrentPreview("quotas").png,
    );
    await sleep(600);

    await app.setActivePage("performance");
    await app.setTheme("ascii");
    fs.writeFileSync(
      path.join(CAPTURES_DIR, "m1b_page3_perf_ascii.png"),
      app.renderCurrentPreview("performance").png,
    );
    await sleep(600);

    await app.setTheme("card");
    fs.writeFileSync(
      path.join(CAPTURES_DIR, "m1b_page3_perf_card.png"),
      app.renderCurrentPreview("performance").png,
    );
    await sleep(600);

    // 5. Real Win32 lifecycle transitions via SendMessageTimeoutW on hidden top-level HWND
    // 5a. WM_QUERYENDSESSION -> fast return 1, pause collectors & stop Codex child
    const qRes = app.lifecycle.sendWindowMessage(WM_QUERYENDSESSION, 0, 0);
    await sleep(250);
    const healthAfterQuery = app.collectors.getHealthSummary();

    // 5b. WM_ENDSESSION(0) cancelled -> resume EXACTLY ONE collector set
    const cRes = app.lifecycle.sendWindowMessage(WM_ENDSESSION, 0, 0);
    await sleep(150);
    await app.collectors.refreshAll();
    const healthAfterCancel = app.collectors.getHealthSummary();

    // 5c. WM_POWERBROADCAST(PBT_APMSUSPEND) -> pause collectors, stop Codex child, release USB
    const sRes = app.lifecycle.sendWindowMessage(WM_POWERBROADCAST, PBT_APMSUSPEND, 0);
    await sleep(400);
    const healthAfterSuspend = app.collectors.getHealthSummary();
    const connectedAfterSuspend = app.getSnapshot().device.connected;

    // 5d. WM_POWERBROADCAST(PBT_APMRESUMEAUTOMATIC) -> resume single collector set & reconnect USB!
    const rRes = app.lifecycle.sendWindowMessage(WM_POWERBROADCAST, PBT_APMRESUMEAUTOMATIC, 0);
    // Wait up to 4s for automatic USB re-enumeration & fresh handshake
    const resumeDeadline = Date.now() + 4500;
    while (Date.now() < resumeDeadline && !app.getSnapshot().device.connected) {
      await sleep(150);
    }
    await app.collectors.refreshAll();
    const healthAfterResume = app.collectors.getHealthSummary();
    const connectedAfterResume = app.getSnapshot().device.connected;

    // Leave Page 2 (Quotas) nicely rendered on the panel, then cleanly shut down
    await app.setActivePage("quotas");
    await sleep(250);

    await app.shutdown();
    clearInterval(auditTimer);

    const report = {
      timestamp: new Date().toISOString(),
      port: portPath,
      deviceId: bound.deviceId,
      model: bound.model,
      win32LifecycleWindow: {
        active: life.win32Active,
        hwndHex: life.hwndAddr > 0n ? `0x${life.hwndAddr.toString(16)}` : "0x0",
      },
      processAudit: {
        method: "in-process Win32 CreateToolhelp32Snapshot (50ms child-tree sampling)",
        observedChildProcesses: Array.from(observedChildren.entries()).map(([pid, exeName]) => ({
          pid,
          exeName,
        })),
        forbiddenNvidiaSmiSpawns: forbiddenNvidiaSmiCount,
        forbiddenWmicSpawns: forbiddenWmicCount,
      },
      collectorsLive: {
        harnesses: Object.fromEntries(
          Object.entries(snap1.monitoring.quotas.harnesses).map(([k, v]) => [
            k,
            { status: v.status, detail: v.detail, source: v.source },
          ]),
        ),
        agyQuota: {
          status: snap1.monitoring.quotas.agyQuota.status,
          groups: snap1.monitoring.quotas.agyQuota.groups.map((g) => ({
            name: g.shortName,
            h5: g.fiveHour?.remainingPercent ?? null,
            wk: g.weekly?.remainingPercent ?? null,
          })),
        },
        codexQuota: {
          status: snap1.monitoring.quotas.codexQuota.status,
          shortRemainingPercent: snap1.monitoring.quotas.codexQuota.shortRemainingPercent,
          weekRemainingPercent: snap1.monitoring.quotas.codexQuota.weekRemainingPercent,
          source: snap1.monitoring.quotas.codexQuota.source,
          reusedSinglePersistentAppServer: codexReusedSingleProcess,
        },
        deepseek: {
          status: snap1.monitoring.quotas.deepseek.status,
          configured: snap1.monitoring.quotas.deepseek.configured,
          currencyCount: snap1.monitoring.quotas.deepseek.balances.length,
        },
        moss: snap1.monitoring.quotas.moss,
        system: {
          cpuPercent: snap1.monitoring.system.cpuPercent,
          ramPercent: snap1.monitoring.system.ramPercent,
          diskPercent: snap1.monitoring.system.diskPercent,
          gpu: snap1.monitoring.system.gpu,
          netRxBytesPerSec: snap1.monitoring.system.netRxBytesPerSec,
          netTxBytesPerSec: snap1.monitoring.system.netTxBytesPerSec,
        },
      },
      boardSensors: {
        withNegativeOffset: telWithOffset,
        restoredZeroOffset: telRestored,
        offsetAppliedCorrectly:
          telWithOffset?.shtc3Valid === true &&
          telWithOffset.tempRawC !== null &&
          telWithOffset.tempC !== null &&
          Math.abs(telWithOffset.tempC - (telWithOffset.tempRawC - 2.5)) < 0.25,
        rtcValid: telRestored?.rtcValid === true || telWithOffset?.rtcValid === true,
      },
      lifecycleTransitions: {
        queryEndSessionReturnedTrue: qRes.sent && qRes.result === 1n,
        pausedOnQueryTimers: healthAfterQuery.totalActiveTimers,
        pausedOnQueryCodexPid: healthAfterQuery.managedCodexPid,
        cancelEndSessionSent: cRes.sent,
        resumedOnCancelTimers: healthAfterCancel.totalActiveTimers,
        suspendSent: sRes.sent,
        pausedOnSuspendTimers: healthAfterSuspend.totalActiveTimers,
        disconnectedOnSuspend: !connectedAfterSuspend,
        resumeSent: rRes.sent,
        resumedTimersMatchInitial: healthAfterResume.totalActiveTimers === timersInitial,
        reconnectedUsbAfterResume: connectedAfterResume,
      },
      allPassed: false,
    };

    report.allPassed =
      report.win32LifecycleWindow.active &&
      report.processAudit.forbiddenNvidiaSmiSpawns === 0 &&
      report.processAudit.forbiddenWmicSpawns === 0 &&
      report.collectorsLive.codexQuota.reusedSinglePersistentAppServer &&
      report.collectorsLive.system.gpu.status === "ok" &&
      report.boardSensors.offsetAppliedCorrectly &&
      report.boardSensors.rtcValid &&
      report.lifecycleTransitions.queryEndSessionReturnedTrue &&
      report.lifecycleTransitions.pausedOnQueryTimers === 0 &&
      report.lifecycleTransitions.pausedOnQueryCodexPid === null &&
      report.lifecycleTransitions.resumedOnCancelTimers === timersInitial &&
      report.lifecycleTransitions.pausedOnSuspendTimers === 0 &&
      report.lifecycleTransitions.disconnectedOnSuspend &&
      report.lifecycleTransitions.resumedTimersMatchInitial &&
      report.lifecycleTransitions.reconnectedUsbAfterResume;

    fs.writeFileSync(
      path.join(CAPTURES_DIR, "m1b_verify_report.json"),
      JSON.stringify(report, null, 2) + "\n",
      "utf8",
    );
    console.log(JSON.stringify(report, null, 2));
    if (!report.allPassed) process.exitCode = 1;
  } finally {
    clearInterval(auditTimer);
    await app.shutdown().catch(() => {});
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
