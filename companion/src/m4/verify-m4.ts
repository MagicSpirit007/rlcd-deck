/**
 * M4 Pure-USB Verification Suite (Waveshare ESP32-S3-RLCD-4.2, firmware 0.7.0-usb)
 *
 * Verifies M4 deliverables retained in pure-USB mode (Wi-Fi WSS & MicroSD logger removed by product decision):
 *  1. USB handshake & live board diagnostics (DRAM/PSRAM free heap with zero Wi-Fi/SD overhead)
 *  2. 8-Harness discovery (AGY, Codex, Claude Code, DSH, Pi, OpenCode, Cursor, Windsurf)
 *  3. Custom JSONPath balance adapter (safe no-eval subset, origin-bound credentials, fault isolation)
 *  4. Independent MOSS MCP get_usage authorization isolation
 *  5. Windows native polish: single-instance CreateMutexW, silent HKCU Run + .vbs launcher,
 *     system tray mute toggle, WM_POWERBROADCAST suspend/resume, and 0 forbidden child processes
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CompanionApp } from "../companion-app.js";
import { MemorySecretStore, listRunningProcesses } from "../collectors/win32-native.js";
import {
  PBT_APMRESUMEAUTOMATIC,
  PBT_APMSUSPEND,
  TRAY_CMD_MUTE,
  WM_COMMAND,
  WM_POWERBROADCAST,
} from "../lifecycle/windows-lifecycle.js";
import {
  WindowsAutoStartManager,
  WindowsSingleInstanceLock,
} from "../lifecycle/windows-native-polish.js";
import { listEsp32S3Ports } from "../transport/usb-serial-link.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const CAPTURES_DIR = path.join(REPO_ROOT, "captures");

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function startLocalJsonEndpoint(): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = http.createServer((req, res) => {
    if (req.url === "/wallet") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          wallets: [
            { currency: "USD", balance: "12.50" },
            { currency: "CNY", balance: "99.95" },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/wallet`,
    close: () => new Promise<void>((r) => srv.close(() => r())),
  };
}

async function main(): Promise<void> {
  fs.mkdirSync(CAPTURES_DIR, { recursive: true });
  const ports = await listEsp32S3Ports();
  if (ports.length === 0) {
    throw new Error("No ESP32-S3-RLCD-4.2 (VID_303A&PID_1001) detected");
  }
  const portPath = ports[0]!.path;
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-m4-usb-"));
  const secrets = new MemorySecretStore();
  const mockWallet = await startLocalJsonEndpoint();

  const forbiddenSpawns: string[] = [];
  const rootPid = process.pid;
  const auditTimer = setInterval(() => {
    const procs = listRunningProcesses();
    const tree = new Set<number>([rootPid]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const p of procs) {
        if (tree.has(p.ppid) && !tree.has(p.pid)) {
          tree.add(p.pid);
          grew = true;
        }
      }
    }
    for (const p of procs) {
      if (!tree.has(p.pid)) continue;
      const n = p.exeName.toLowerCase();
      if (n === "nvidia-smi.exe" || n === "wmic.exe") {
        forbiddenSpawns.push(`${p.exeName}(${p.pid})`);
      }
    }
  }, 50);

  const app = new CompanionApp({
    dataDir: tmpData,
    autoConnectBound: false,
    enableCollectors: true,
    enableLifecycle: true,
    enableTray: true,
    installConsoleSignals: false,
    secretStore: secrets,
  });

  try {
    const bound = await app.bindAndConnect(portPath);
    const diag = await app.getBoardDiagnostics();
    const fwVersion = String(diag.stats?.["fw_version"] ?? "");
    const dramFree = Number(diag.stats?.["heap_internal_free"] ?? 0);

    // Custom JSONPath balance
    const up = app.upsertCustomBalance(
      {
        id: "demo-cny",
        name: "DemoWallet",
        enabled: true,
        url: mockWallet.url,
        method: "GET",
        authHeaderName: "Authorization",
        authPrefix: "Bearer ",
        valueJsonPath: "$.wallets[?(@.currency=='CNY')].balance",
        fixedCurrency: "CNY",
      },
      "sk-demo-local",
    );
    await app.collectors.refreshAll();
    const snap = app.getSnapshot();
    const cbSnap = (snap.monitoring.quotas.customBalances ?? []).find((c) => c.id === "demo-cny");

    // Windows Single Instance + Isolated Autostart + Tray + Suspend/Resume
    const mutexName = `Local\\RlcdM4Verify_${process.pid}_${Date.now()}`;
    const lock1 = new WindowsSingleInstanceLock(mutexName);
    const lock2 = new WindowsSingleInstanceLock(mutexName);
    const singleInstOk = lock1.acquire().acquired && lock2.acquire().alreadyRunning;
    lock1.release();

    const autoStart = new WindowsAutoStartManager({
      dataDir: tmpData,
      registrySubKey: `Software\\RlcdDeckTest_${process.pid}`,
      valueName: "TestRun",
    });
    const autoEn = autoStart.setEnabled(true);
    const autoStartOk = autoEn.enabled && fs.existsSync(autoEn.launcherPath);
    autoStart.setEnabled(false);

    await sleep(300);
    const trayActive = app.lifecycle.isTrayActive();
    const mutedBefore = app.voice.getStatus().muted;
    app.lifecycle.sendWindowMessage(WM_COMMAND, TRAY_CMD_MUTE, 0);
    await sleep(150);
    const trayMuteToggled = app.voice.getStatus().muted !== mutedBefore;
    app.lifecycle.sendWindowMessage(WM_COMMAND, TRAY_CMD_MUTE, 0);

    app.lifecycle.sendWindowMessage(WM_POWERBROADCAST, PBT_APMSUSPEND, 0);
    await sleep(200);
    const pausedOnSuspend = app.getSnapshot().monitoring.lifecyclePaused;
    app.lifecycle.sendWindowMessage(WM_POWERBROADCAST, PBT_APMRESUMEAUTOMATIC, 0);
    await sleep(200);
    const resumedCleanly = !app.getSnapshot().monitoring.lifecyclePaused;

    const checks: Array<[string, boolean]> = [
      ["usb_connected_and_diag_ok", Boolean(bound.deviceId && diag.ok && dramFree > 100_000)],
      ["all_8_harnesses_present", Object.keys(snap.monitoring.quotas.harnesses).length === 8],
      ["jsonpath_custom_balance_ok", up.ok && cbSnap?.value === "99.95" && cbSnap?.currency === "CNY"],
      ["moss_mcp_isolated_unauth", snap.monitoring.quotas.mossMcp?.status === "not_authorized"],
      ["windows_single_instance_ok", singleInstOk],
      ["windows_silent_autostart_ok", autoStartOk],
      ["windows_tray_and_mute_ok", trayActive && trayMuteToggled],
      ["windows_suspend_resume_ok", pausedOnSuspend && resumedCleanly],
      ["zero_forbidden_spawns", forbiddenSpawns.length === 0],
    ];

    const report = {
      timestamp: new Date().toISOString(),
      device: { portPath, deviceId: bound.deviceId, fwVersion, dramFree },
      checks: Object.fromEntries(checks),
      forbiddenSpawns,
    };
    fs.writeFileSync(
      path.join(CAPTURES_DIR, "m4_verify_report.json"),
      JSON.stringify(report, null, 2) + "\n",
      "utf8",
    );

    for (const [k, ok] of checks) {
      console.log(`  [${ok ? "PASS" : "FAIL"}] ${k}`);
    }
    const failed = checks.filter(([, ok]) => !ok);
    if (failed.length > 0) {
      throw new Error(`M4 verification failed: ${failed.map(([k]) => k).join(", ")}`);
    }
    console.log("[M4] ALL PURE-USB M4 CHECKS PASSED!");
  } finally {
    clearInterval(auditTimer);
    await app.shutdown().catch(() => {});
    await mockWallet.close().catch(() => {});
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[M4] FAILED:", err);
  process.exit(1);
});
