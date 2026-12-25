import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { HarnessId, HarnessSnapshot } from "../types.js";
import { listRunningProcesses, type RunningProcessInfo } from "../win32-native.js";

function findBinaryOnPath(names: string[], extraPaths: string[] = []): string | null {
  for (const p of extraPaths) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {
      // ignore
    }
  }
  const dirs = (process.env["PATH"] ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

/**
 * Find the newest file mtime up to depth 2 under rootDir without reading file contents.
 */
function newestFileMtimeMs(rootDir: string, extFilter?: string, maxDepth = 2): number {
  let latest = 0;
  function walk(dir: string, depth: number): void {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        if (extFilter && !ent.name.toLowerCase().endsWith(extFilter)) continue;
        try {
          const mt = fs.statSync(full).mtimeMs || 0;
          if (mt > latest) latest = mt;
        } catch {
          // ignore
        }
      }
    }
  }
  if (fs.existsSync(rootDir)) walk(rootDir, 0);
  return latest;
}

function fetchLoopbackJson(urlStr: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const u = new URL(urlStr);
  if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") {
    return Promise.reject(new Error("non-loopback endpoint rejected"));
  }
  return new Promise((resolve, reject) => {
    const req = http.get(
      { hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          if (raw.length < 64 * 1024) raw += c;
        });
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(raw) as Record<string, unknown>);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

export interface LocalHarnessBaseOptions {
  homeDir?: string;
  pollMs?: number;
  cacheTtlMs?: number;
  listProcesses?: () => RunningProcessInfo[];
  binaryPathOverride?: string | null;
}

abstract class BaseLocalHarnessCollector extends EventEmitter {
  protected readonly homeDir: string;
  protected readonly pollMs: number;
  protected readonly cacheTtlMs: number;
  protected readonly listProcessesFn: () => RunningProcessInfo[];
  protected readonly binaryPathOverride?: string | null;

  private timer: NodeJS.Timeout | null = null;
  private paused = false;
  private inFlightPromise: Promise<HarnessSnapshot> | null = null;
  private failures = 0;
  protected lastSuccessAt = 0;
  protected snapshot: HarnessSnapshot;

  constructor(
    id: HarnessId,
    label: string,
    shortLabel: string,
    source: string,
    options: LocalHarnessBaseOptions = {},
  ) {
    super();
    this.homeDir = options.homeDir ?? os.homedir();
    this.pollMs = Math.max(5000, options.pollMs ?? 15_000);
    this.cacheTtlMs = Math.max(15_000, options.cacheTtlMs ?? 90_000);
    this.listProcessesFn = options.listProcesses ?? listRunningProcesses;
    this.binaryPathOverride = options.binaryPathOverride;
    this.snapshot = {
      id,
      label,
      shortLabel,
      status: "unavailable",
      detail: "待检测",
      activeCount: 0,
      source,
      updatedAt: 0,
      lastSuccessAt: 0,
      stale: false,
    };
  }

  start(): void {
    this.paused = false;
    if (this.timer) return;
    void this.pollNow();
  }

  pause(): void {
    this.paused = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  resume(): void {
    if (!this.paused && this.timer) return;
    this.paused = false;
    void this.pollNow();
  }

  stop(): void {
    this.pause();
  }

  activeTimerCount(): number {
    return this.timer ? 1 : 0;
  }

  getSnapshot(): HarnessSnapshot {
    return { ...this.snapshot };
  }

  private scheduleNext(delayMs: number): void {
    if (this.paused) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pollNow();
    }, delayMs);
    this.timer.unref?.();
  }

  protected abstract probeOnce(nowMs: number): Promise<HarnessSnapshot>;

  pollNow(): Promise<HarnessSnapshot> {
    if (this.inFlightPromise) return this.inFlightPromise;
    const p = this.runPoll().finally(() => {
      if (this.inFlightPromise === p) this.inFlightPromise = null;
    });
    this.inFlightPromise = p;
    return p;
  }

  private async runPoll(): Promise<HarnessSnapshot> {
    const now = Date.now();
    try {
      const next = await this.probeOnce(now);
      if (next.status === "unavailable") {
        this.failures = Math.min(this.failures + 1, 4);
        const canStale = this.lastSuccessAt > 0 && now - this.lastSuccessAt < this.cacheTtlMs;
        if (canStale) {
          this.snapshot = {
            ...this.snapshot,
            status: "stale",
            stale: true,
            detail: "状态过期",
            error: next.error,
          };
        } else {
          this.snapshot = next;
        }
        this.emit("updated");
        this.scheduleNext(Math.min(60_000, 5000 * 2 ** (this.failures - 1)));
      } else {
        this.failures = 0;
        if (next.status === "active" || next.status === "idle") {
          this.lastSuccessAt = now;
        } else {
          this.lastSuccessAt = 0;
        }
        this.snapshot = next;
        this.emit("updated");
        this.scheduleNext(this.pollMs);
      }
      return this.getSnapshot();
    } catch (err) {
      this.failures = Math.min(this.failures + 1, 4);
      const canStale = this.lastSuccessAt > 0 && now - this.lastSuccessAt < this.cacheTtlMs;
      const errMsg = err instanceof Error ? err.message : String(err);
      this.snapshot = canStale
        ? { ...this.snapshot, status: "stale", stale: true, detail: "采集过期", error: errMsg }
        : {
            ...this.snapshot,
            status: "unavailable",
            stale: false,
            detail: "不可用",
            updatedAt: now,
            error: errMsg,
          };
      this.emit("updated");
      this.scheduleNext(Math.min(60_000, 5000 * 2 ** (this.failures - 1)));
      return this.getSnapshot();
    }
  }
}

// ---------- 1. Claude Code Collector (~/.claude/) ----------

export class ClaudeCodeCollector extends BaseLocalHarnessCollector {
  constructor(options: LocalHarnessBaseOptions = {}) {
    super("claude", "Claude Code", "CLD", "claude_local", options);
  }

  protected async probeOnce(nowMs: number): Promise<HarnessSnapshot> {
    const claudeDir = path.join(this.homeDir, ".claude");
    const bin =
      this.binaryPathOverride !== undefined
        ? this.binaryPathOverride
        : findBinaryOnPath(
            process.platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"],
            [path.join(this.homeDir, ".local", "bin", "claude.exe")],
          );

    const dirExists = fs.existsSync(claudeDir);
    if (!bin && !dirExists) {
      return {
        ...this.snapshot,
        status: "not_installed",
        detail: "未安装",
        activeCount: 0,
        updatedAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    const hasCreds =
      Boolean(process.env["ANTHROPIC_API_KEY"]?.trim()) ||
      fs.existsSync(path.join(claudeDir, ".credentials.json")) ||
      fs.existsSync(path.join(this.homeDir, ".claude.json")) ||
      fs.existsSync(path.join(claudeDir, "history.jsonl")) ||
      fs.existsSync(path.join(claudeDir, "projects"));

    if (!hasCreds) {
      return {
        ...this.snapshot,
        status: "login_required",
        detail: "需登录 Claude",
        activeCount: 0,
        updatedAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    const procs = this.listProcessesFn();
    const claudeProcs = procs.filter((p) => p.exeName === "claude.exe" || p.exeName === "claude");
    const latestProjMtime = newestFileMtimeMs(path.join(claudeDir, "projects"), ".jsonl", 2);
    const latestSessMtime = newestFileMtimeMs(path.join(claudeDir, "sessions"), undefined, 1);
    const latestMtime = Math.max(latestProjMtime, latestSessMtime);

    const recentlyActive = latestMtime > 0 && nowMs - latestMtime <= 30_000;
    if (recentlyActive || (claudeProcs.length > 0 && latestMtime > 0 && nowMs - latestMtime <= 120_000)) {
      return {
        ...this.snapshot,
        status: "active",
        detail: claudeProcs.length > 0 ? `运行中 (${claudeProcs.length})` : "会话活跃",
        activeCount: Math.max(1, claudeProcs.length),
        updatedAt: nowMs,
        lastSuccessAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    return {
      ...this.snapshot,
      status: "idle",
      detail: claudeProcs.length > 0 ? "进程空闲" : "已安装空闲",
      activeCount: 0,
      updatedAt: nowMs,
      lastSuccessAt: nowMs,
      stale: false,
      error: undefined,
    };
  }
}

// ---------- 2. DSH Collector (local /state or ~/.dsh/) ----------

export interface DshCollectorOptions extends LocalHarnessBaseOptions {
  stateUrl?: string;
  fetchState?: (url: string, timeoutMs: number) => Promise<Record<string, unknown>>;
}

export class DshCollector extends BaseLocalHarnessCollector {
  private readonly stateUrl?: string;
  private readonly fetchStateFn: (url: string, timeoutMs: number) => Promise<Record<string, unknown>>;

  constructor(options: DshCollectorOptions = {}) {
    super("dsh", "DSH", "DSH", "dsh_local", options);
    this.stateUrl = options.stateUrl ?? process.env["DSH_STATE_URL"]?.trim() ?? undefined;
    this.fetchStateFn = options.fetchState ?? fetchLoopbackJson;
  }

  protected async probeOnce(nowMs: number): Promise<HarnessSnapshot> {
    // 1. Optional local loopback /state endpoint (if configured)
    if (this.stateUrl) {
      try {
        const st = await this.fetchStateFn(this.stateUrl, 1200);
        const stateStr = String(st["state"] ?? st["status"] ?? "").toLowerCase();
        const isActive = ["working", "active", "thinking", "running", "tool"].includes(stateStr);
        return {
          ...this.snapshot,
          status: isActive ? "active" : "idle",
          detail: isActive ? `运行中 (${stateStr})` : "在线空闲",
          activeCount: isActive ? 1 : 0,
          source: "dsh_state_api",
          updatedAt: nowMs,
          lastSuccessAt: nowMs,
          stale: false,
          error: undefined,
        };
      } catch (err) {
        // Fall through to local ~/.dsh/ inspection unless no local files exist
        if (!fs.existsSync(path.join(this.homeDir, ".dsh"))) {
          return {
            ...this.snapshot,
            status: "unavailable",
            detail: "/state 不可达",
            activeCount: 0,
            source: "dsh_state_api",
            updatedAt: nowMs,
            stale: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    const dshDir = path.join(this.homeDir, ".dsh");
    const bin =
      this.binaryPathOverride !== undefined
        ? this.binaryPathOverride
        : findBinaryOnPath(
            process.platform === "win32" ? ["dsh.cmd", "dsh.exe"] : ["dsh"],
            [],
          );

    if (!bin && !fs.existsSync(dshDir)) {
      return {
        ...this.snapshot,
        status: "not_installed",
        detail: "未安装",
        activeCount: 0,
        source: "dsh_local",
        updatedAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    // Check credentials presence only (never read or log content of .credentials.yaml)
    const credPath = path.join(dshDir, ".credentials.yaml");
    let hasCreds = false;
    try {
      hasCreds = fs.existsSync(credPath) && fs.statSync(credPath).size > 8;
    } catch {
      hasCreds = false;
    }

    if (!hasCreds) {
      return {
        ...this.snapshot,
        status: "login_required",
        detail: "需配置凭证",
        activeCount: 0,
        source: "dsh_local",
        updatedAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    const procs = this.listProcessesFn();
    const dshProcs = procs.filter(
      (p) => p.exeName === "dsh.exe" || p.exeName.includes("deepseek harness"),
    );
    const latestSessMtime = newestFileMtimeMs(path.join(dshDir, "sessions"), undefined, 2);
    const isActive = latestSessMtime > 0 && nowMs - latestSessMtime <= 30_000;

    return {
      ...this.snapshot,
      status: isActive ? "active" : "idle",
      detail: isActive ? "会话活跃" : dshProcs.length > 0 ? "客户端空闲" : "已安装空闲",
      activeCount: isActive ? Math.max(1, dshProcs.length) : 0,
      source: "dsh_local",
      updatedAt: nowMs,
      lastSuccessAt: nowMs,
      stale: false,
      error: undefined,
    };
  }
}

// ---------- 3. Pi Collector (~/.pi/) ----------

export class PiCollector extends BaseLocalHarnessCollector {
  constructor(options: LocalHarnessBaseOptions = {}) {
    super("pi", "Pi", "PI", "pi_local", options);
  }

  protected async probeOnce(nowMs: number): Promise<HarnessSnapshot> {
    const piDir = path.join(this.homeDir, ".pi");
    const piAgentDir = path.join(piDir, "agent");
    const appData = process.env["APPDATA"] ?? path.join(this.homeDir, "AppData", "Roaming");
    const bin =
      this.binaryPathOverride !== undefined
        ? this.binaryPathOverride
        : findBinaryOnPath(
            process.platform === "win32" ? ["pi.cmd", "pi.ps1", "pi.exe"] : ["pi"],
            [path.join(appData, "npm", "pi.cmd"), path.join(appData, "npm", "pi.ps1")],
          );

    if (!bin && !fs.existsSync(piDir)) {
      return {
        ...this.snapshot,
        status: "not_installed",
        detail: "未安装",
        activeCount: 0,
        updatedAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    // Check auth presence only (never read/store secret tokens)
    const authPath = path.join(piAgentDir, "auth.json");
    let hasAuth = false;
    try {
      hasAuth = fs.existsSync(authPath) && fs.statSync(authPath).size > 4;
    } catch {
      hasAuth = false;
    }
    if (!hasAuth) {
      return {
        ...this.snapshot,
        status: "login_required",
        detail: "需配置认证",
        activeCount: 0,
        updatedAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    const latestSessMtime = newestFileMtimeMs(path.join(piAgentDir, "sessions"), ".jsonl", 2);
    const isActive = latestSessMtime > 0 && nowMs - latestSessMtime <= 30_000;

    return {
      ...this.snapshot,
      status: isActive ? "active" : "idle",
      detail: isActive ? "会话活跃" : "已就绪空闲",
      activeCount: isActive ? 1 : 0,
      updatedAt: nowMs,
      lastSuccessAt: nowMs,
      stale: false,
      error: undefined,
    };
  }
}
