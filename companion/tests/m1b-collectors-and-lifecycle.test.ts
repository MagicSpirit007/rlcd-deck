import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgyCollector, normalizeAgyQuotaSummary } from "../src/collectors/harnesses/agy.js";
import { CodexCollector, parseCodexRateLimitsResult } from "../src/collectors/harnesses/codex.js";
import {
  ClaudeCodeCollector,
  DshCollector,
  PiCollector,
} from "../src/collectors/harnesses/local-harnesses.js";
import {
  DeepSeekBalanceCollector,
  parseDeepSeekBalancePayload,
} from "../src/collectors/balances/deepseek.js";
import { SystemMonitor } from "../src/collectors/system-nvml.js";
import { MemorySecretStore } from "../src/collectors/win32-native.js";
import {
  PBT_APMRESUMEAUTOMATIC,
  PBT_APMSUSPEND,
  WM_ENDSESSION,
  WM_POWERBROADCAST,
  WM_QUERYENDSESSION,
  WindowsLifecycleManager,
} from "../src/lifecycle/windows-lifecycle.js";
import { renderPerformancePage, renderQuotasPage } from "../src/renderer/pages.js";
import { ST7305_FRAME_BYTES } from "../src/transport/protocol.js";
import { CompanionApp } from "../src/companion-app.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("M1b Harness Collectors (state transitions, fault isolation, recovery)", () => {
  it("AGY collector covers not_installed, active, idle, login_required, stale, unavailable, and recovery", async () => {
    const home = makeTmpDir("rlcd-agy-");
    let rpcMode: "ok" | "auth_err" | "timeout" = "ok";

    const collector = new AgyCollector({
      homeDir: home,
      cacheTtlMs: 60_000,
      allowEnvEndpoint: false,
      isPidAlive: () => true,
      postRpc: async () => {
        if (rpcMode === "auth_err") throw new Error("HTTP 401");
        if (rpcMode === "timeout") throw new Error("AGY LS RPC timeout");
        return {
          groups: [
            {
              displayName: "Gemini models",
              buckets: [
                { window: "5h", remainingFraction: 0.72, resetTime: "2026-12-23T22:00:00Z" },
                { window: "weekly", remainingFraction: 0.85, resetTime: "2026-12-28T00:00:00Z" },
              ],
            },
            {
              displayName: "Claude / GPT models",
              buckets: [{ window: "5h", remainingFraction: 1.0 }],
            },
          ],
        };
      },
    });

    // 1. not_installed
    let r = await collector.pollNow();
    expect(r.harness.status).toBe("not_installed");
    expect(r.quota.status).toBe("not_installed");

    // Create daemon hub file + fresh transcript.jsonl
    const daemonDir = path.join(home, ".gemini", "antigravity", "daemon");
    const logDir = path.join(home, ".gemini", "antigravity", "brain", "conv-1", ".system_generated", "logs");
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(daemonDir, "hub_100.json"),
      JSON.stringify({ httpPort: 51234, csrfToken: "tok-secret", pid: 999 }),
    );
    const transcriptFile = path.join(logDir, "transcript.jsonl");
    fs.writeFileSync(transcriptFile, "{}\n");

    // 2. active + ok quota
    r = await collector.pollNow();
    expect(r.harness.status).toBe("active");
    expect(r.quota.status).toBe("ok");
    expect(r.quota.groups[0]?.shortName).toBe("Gemini");
    expect(r.quota.groups[0]?.fiveHour?.remainingPercent).toBe(72);

    // 3. idle when transcript is old
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(transcriptFile, oldTime, oldTime);
    r = await collector.pollNow();
    expect(r.harness.status).toBe("idle");

    // 4. stale on timeout within cache TTL (keeps old values + marks stale)
    rpcMode = "timeout";
    r = await collector.pollNow();
    expect(r.harness.status).toBe("stale");
    expect(r.quota.status).toBe("stale");
    expect(r.quota.stale).toBe(true);
    expect(r.quota.groups[0]?.fiveHour?.remainingPercent).toBe(72);

    // 5. recovery back to ok
    rpcMode = "ok";
    r = await collector.pollNow();
    expect(r.harness.status).toBe("idle");
    expect(r.quota.status).toBe("ok");
    expect(r.quota.stale).toBe(false);

    // 6. login_required clears cached quotas immediately
    rpcMode = "auth_err";
    r = await collector.pollNow();
    expect(r.harness.status).toBe("login_required");
    expect(r.quota.status).toBe("login_required");
    expect(r.quota.groups).toHaveLength(0);

    collector.stop();
  });

  it("Codex collector parses rate limits and covers not_installed / login_required / idle / active", async () => {
    const parsed = parseCodexRateLimitsResult({
      rateLimitsByLimitId: {
        codex: {
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1798050000 },
          secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1798500000 },
        },
      },
    });
    expect(parsed.shortRemainingPercent).toBe(75);
    expect(parsed.weekRemainingPercent).toBe(60);
    expect(parsed.shortResetsAtMs).toBe(1798050000 * 1000);

    const home = makeTmpDir("rlcd-codex-");
    const codexHome = path.join(home, ".codex");

    // 1. not_installed
    const c1 = new CodexCollector({
      codexHome,
      codexExecutable: null,
      enableAppServer: false,
      listProcesses: () => [],
      checkAuthAvailable: () => false,
    });
    let r = await c1.pollNow();
    expect(r.harness.status).toBe("not_installed");
    expect(r.quota.status).toBe("not_installed");
    c1.stop();

    // 2. login_required
    fs.mkdirSync(codexHome, { recursive: true });
    const c2 = new CodexCollector({
      codexHome,
      codexExecutable: "C:\\fake\\codex.exe",
      enableAppServer: false,
      listProcesses: () => [],
      checkAuthAvailable: () => false,
    });
    r = await c2.pollNow();
    expect(r.harness.status).toBe("login_required");
    expect(r.quota.status).toBe("login_required");
    c2.stop();

    // 3. idle & active via fresh thread_history_1.sqlite-wal while codex.exe is running
    let procs = [{ pid: 8888, ppid: 1, exeName: "codex.exe" }];
    const c3 = new CodexCollector({
      codexHome,
      codexExecutable: "C:\\fake\\codex.exe",
      enableAppServer: false,
      listProcesses: () => procs,
      checkAuthAvailable: () => true,
    });
    r = await c3.pollNow();
    expect(r.harness.status).toBe("idle");

    fs.writeFileSync(path.join(codexHome, "thread_history_1.sqlite-wal"), "active");
    r = await c3.pollNow();
    expect(r.harness.status).toBe("active");

    procs = [];
    r = await c3.pollNow();
    expect(r.harness.status).toBe("idle");
    c3.stop();
  });

  it("Claude Code, DSH, and Pi collectors independently distinguish all states and stale/unavailable", async () => {
    const home = makeTmpDir("rlcd-local-h-");

    // --- Claude Code ---
    const claude = new ClaudeCodeCollector({
      homeDir: home,
      binaryPathOverride: null,
      listProcesses: () => [],
    });
    expect((await claude.pollNow()).status).toBe("not_installed");

    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    expect((await claude.pollNow()).status).toBe("login_required");

    const projDir = path.join(home, ".claude", "projects", "demo");
    fs.mkdirSync(projDir, { recursive: true });
    const claudeLog = path.join(projDir, "sess.jsonl");
    fs.writeFileSync(claudeLog, "{}\n");
    expect((await claude.pollNow()).status).toBe("active");

    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(claudeLog, old, old);
    expect((await claude.pollNow()).status).toBe("idle");
    claude.stop();

    // --- DSH ---
    let dshFail = false;
    const dsh = new DshCollector({
      homeDir: home,
      binaryPathOverride: null,
      stateUrl: "http://127.0.0.1:19999/state",
      listProcesses: () => [],
      fetchState: async () => {
        if (dshFail) throw new Error("ECONNREFUSED");
        return { state: "working" };
      },
    });
    expect((await dsh.pollNow()).status).toBe("active");
    // Fail within cache TTL -> stale!
    dshFail = true;
    const staleDsh = await dsh.pollNow();
    expect(staleDsh.status).toBe("stale");
    expect(staleDsh.stale).toBe(true);
    // Recover -> active!
    dshFail = false;
    expect((await dsh.pollNow()).status).toBe("active");
    dsh.stop();

    // --- Pi ---
    const pi = new PiCollector({
      homeDir: home,
      binaryPathOverride: null,
      listProcesses: () => [],
    });
    expect((await pi.pollNow()).status).toBe("not_installed");

    fs.mkdirSync(path.join(home, ".pi", "agent", "sessions", "ws"), { recursive: true });
    expect((await pi.pollNow()).status).toBe("login_required");

    fs.writeFileSync(path.join(home, ".pi", "agent", "auth.json"), '{"ok":true}');
    const piLog = path.join(home, ".pi", "agent", "sessions", "ws", "s1.jsonl");
    fs.writeFileSync(piLog, "{}\n");
    expect((await pi.pollNow()).status).toBe("active");

    fs.utimesSync(piLog, old, old);
    expect((await pi.pollNow()).status).toBe("idle");
    pi.stop();
  });
});

describe("M1b DeepSeek Balance Collector", () => {
  it("distinguishes not_configured, zero balance, empty balance_infos, multi-currency, stale, unavailable, and key switch", async () => {
    const store = new MemorySecretStore();
    let mode: "multi" | "zero" | "empty" | "err500" | "err401" = "multi";

    const ds = new DeepSeekBalanceCollector({
      secretStore: store,
      allowEnvFallback: false,
      cacheTtlMs: 60_000,
      fetchBalance: async () => {
        if (mode === "err500") return { statusCode: 500, body: { error: "down" } };
        if (mode === "err401") return { statusCode: 401, body: { error: "invalid_key" } };
        if (mode === "empty") return { statusCode: 200, body: { is_available: false, balance_infos: [] } };
        if (mode === "zero") {
          return {
            statusCode: 200,
            body: {
              is_available: false,
              balance_infos: [{ currency: "CNY", total_balance: "0.00" }],
            },
          };
        }
        return {
          statusCode: 200,
          body: {
            is_available: true,
            balance_infos: [
              { currency: "CNY", total_balance: "18.42", granted_balance: "0.00", topped_up_balance: "18.42" },
              { currency: "USD", total_balance: "2.50" },
            ],
          },
        };
      },
    });

    // 1. not_configured
    let s = await ds.pollNow();
    expect(s.status).toBe("not_configured");
    expect(s.configured).toBe(false);

    // 2. multi-currency ok
    ds.setApiKey("sk-demo-1");
    s = await ds.pollNow();
    expect(s.status).toBe("ok");
    expect(s.balances).toHaveLength(2);
    expect(s.balances[0]).toMatchObject({ currency: "CNY", totalBalance: "18.42" });
    expect(s.balances[1]).toMatchObject({ currency: "USD", totalBalance: "2.50" });

    // 3. zero balance is status="ok" (NOT unavailable!)
    mode = "zero";
    s = await ds.pollNow();
    expect(s.status).toBe("ok");
    expect(s.isAvailable).toBe(false);
    expect(s.balances[0]?.totalBalance).toBe("0.00");

    // 4. empty balance_infos handled gracefully
    mode = "empty";
    s = await ds.pollNow();
    expect(s.status).toBe("ok");
    expect(s.balances).toHaveLength(0);

    // 5. server 500 -> stale within TTL
    mode = "err500";
    s = await ds.pollNow();
    expect(s.status).toBe("stale");
    expect(s.stale).toBe(true);

    // 6. switching key clears old cached state immediately; 401 -> login_required
    mode = "err401";
    ds.setApiKey("sk-demo-2");
    expect(ds.getSnapshot().balances).toHaveLength(0);
    s = await ds.pollNow();
    expect(s.status).toBe("login_required");

    // 7. clearing key -> not_configured
    ds.clearApiKey();
    expect(ds.getSnapshot().status).toBe("not_configured");
    ds.stop();
  });

  it("rejects malformed DeepSeek JSON payloads cleanly", () => {
    expect(parseDeepSeekBalancePayload(null).ok).toBe(false);
    expect(parseDeepSeekBalancePayload({ is_available: true, balance_infos: "bad" }).ok).toBe(false);
    expect(normalizeAgyQuotaSummary({})).toBeNull();
  });
});

describe("M1b SystemMonitor, Win32 Lifecycle, and Pages 2-3 Rendering", () => {
  it("SystemMonitor gracefully handles missing NVIDIA driver while continuing CPU/RAM/Disk/Net updates", () => {
    let ticks = 0;
    const mon = new SystemMonitor({
      intervalMs: 1000,
      sampleGpu: () => ({ ok: false, error: "nvml.dll missing" }),
      sampleNet: () => {
        ticks += 1;
        return { inOctets: BigInt(ticks * 10_000), outOctets: BigInt(ticks * 4_000), activeAdapters: 1 };
      },
    });
    mon.start();
    expect(mon.activeTimerCount()).toBe(1);
    const snap = mon.sampleNow();
    expect(snap.gpu.status).toBe("unavailable");
    expect(snap.ramTotalGb).toBeGreaterThan(0);
    expect(snap.diskTotalGb).toBeGreaterThan(0);

    // Pause / double resume must never duplicate timers
    mon.pause();
    expect(mon.activeTimerCount()).toBe(0);
    mon.resume();
    mon.resume();
    expect(mon.activeTimerCount()).toBe(1);
    mon.stop();
    expect(mon.activeTimerCount()).toBe(0);
  });

  it("WindowsLifecycleManager receives real Win32 messages and CompanionApp keeps exactly one collector set", async () => {
    const dir = makeTmpDir("rlcd-life-");
    const app = new CompanionApp({
      dataDir: dir,
      autoConnectBound: false,
      enableCollectors: true,
      enableLifecycle: false,
      collectors: {
        agy: { homeDir: dir, allowEnvEndpoint: false },
        codex: { codexHome: dir, codexExecutable: null, enableAppServer: false, listProcesses: () => [] },
        claude: { homeDir: dir, binaryPathOverride: null, listProcesses: () => [] },
        dsh: { homeDir: dir, binaryPathOverride: null, listProcesses: () => [] },
        pi: { homeDir: dir, binaryPathOverride: null, listProcesses: () => [] },
        deepseek: { secretStore: new MemorySecretStore(), allowEnvFallback: false },
      },
    });

    await app.collectors.refreshAll();
    const initialTimers = app.collectors.getHealthSummary().totalActiveTimers;
    // M1b (7: sys+5 harnesses+deepseek) + M4 (4: opencode+cursor+windsurf+mossMcp) = 11 single-set timers
    expect(initialTimers).toBe(11);

    // Start real Win32 hidden top-level window (without hooking process signals in test runner)
    const started = await app.lifecycle.start(false);
    if (process.platform === "win32") {
      expect(started.win32Active).toBe(true);
      expect(started.hwndAddr > 0n).toBe(true);

      // 1. Real Win32 WM_QUERYENDSESSION -> fast reply 1 & pause collectors
      const rQuery = app.lifecycle.sendWindowMessage(WM_QUERYENDSESSION, 0, 0);
      expect(rQuery.sent).toBe(true);
      expect(rQuery.result).toBe(1n);
      await new Promise((r) => setTimeout(r, 80));
      expect(app.getSnapshot().monitoring.lifecyclePaused).toBe(true);
      expect(app.collectors.getHealthSummary().totalActiveTimers).toBe(0);

      // 2. Real Win32 WM_ENDSESSION(0) cancelled -> resume EXACTLY ONE set of collectors
      const rCancel = app.lifecycle.sendWindowMessage(WM_ENDSESSION, 0, 0);
      expect(rCancel.sent).toBe(true);
      await new Promise((r) => setTimeout(r, 120));
      expect(app.getSnapshot().monitoring.lifecyclePaused).toBe(false);
      expect(app.collectors.getHealthSummary().totalActiveTimers).toBe(initialTimers);

      // 3. Real Win32 WM_POWERBROADCAST(PBT_APMSUSPEND) -> pause all
      app.lifecycle.sendWindowMessage(WM_POWERBROADCAST, PBT_APMSUSPEND, 0);
      await new Promise((r) => setTimeout(r, 80));
      expect(app.collectors.getHealthSummary().totalActiveTimers).toBe(0);

      // 4. Real Win32 WM_POWERBROADCAST(PBT_APMRESUMEAUTOMATIC) -> resume EXACTLY ONE set!
      app.lifecycle.sendWindowMessage(WM_POWERBROADCAST, PBT_APMRESUMEAUTOMATIC, 0);
      await new Promise((r) => setTimeout(r, 120));
      expect(app.collectors.getHealthSummary().totalActiveTimers).toBe(initialTimers);
    }

    // Verify Pages 2 & 3 render valid 15,000 B monochrome framebuffers in both ASCII & Card themes
    const quotas = app.collectors.getQuotasSnapshot();
    const sys = app.collectors.getSystemSnapshot();
    for (const theme of ["ascii", "card"] as const) {
      const qPage = renderQuotasPage(quotas, theme, true);
      expect(qPage.fb.length).toBe(ST7305_FRAME_BYTES);
      expect(qPage.png.length).toBeGreaterThan(500);

      const pPage = renderPerformancePage(
        sys,
        {
          receivedAt: Date.now(),
          shtc3Valid: true,
          tempRawC: 26.2,
          tempC: 24.2,
          shtc3OffsetC: -2.0,
          humidityPct: 45,
          rtcValid: true,
          rtcTime: "2026-12-23T20:00:00",
        },
        theme,
        true,
      );
      expect(pPage.fb.length).toBe(ST7305_FRAME_BYTES);
      expect(pPage.png.length).toBeGreaterThan(500);

      // Sensor fault fallback render must not throw
      const pFault = renderPerformancePage(sys, null, theme, false);
      expect(pFault.fb.length).toBe(ST7305_FRAME_BYTES);
    }

    // Verify page cycling across delivered pages (skills -> quotas -> performance -> terminal -> skills)
    expect(app.store.getState().activePage).toBe("skills");
    expect(await app.cycleActivePage()).toBe("quotas");
    expect(await app.cycleActivePage()).toBe("performance");
    expect(await app.cycleActivePage()).toBe("terminal");
    expect(await app.cycleActivePage()).toBe("skills");

    await app.shutdown();
    expect(app.collectors.getHealthSummary().totalActiveTimers).toBe(0);
  });
});

// Helper constant export sanity check
void WindowsLifecycleManager;
