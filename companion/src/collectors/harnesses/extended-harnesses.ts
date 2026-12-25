import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HarnessId, HarnessSnapshot } from "../types.js";
import { listRunningProcesses, type RunningProcessInfo } from "../win32-native.js";
import type { LocalHarnessBaseOptions } from "./local-harnesses.js";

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

function newestFileMtimeMs(rootDir: string, maxDepth = 2): number {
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

abstract class BaseExtendedHarnessCollector extends EventEmitter {
  protected readonly homeDir: string;
  protected readonly appDataDir: string;
  protected readonly localAppDataDir: string;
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
    options: LocalHarnessBaseOptions & { appDataDir?: string; localAppDataDir?: string } = {},
  ) {
    super();
    this.homeDir = options.homeDir ?? os.homedir();
    this.appDataDir =
      options.appDataDir ?? process.env["APPDATA"] ?? path.join(this.homeDir, "AppData", "Roaming");
    this.localAppDataDir =
      options.localAppDataDir ??
      process.env["LOCALAPPDATA"] ??
      path.join(this.homeDir, "AppData", "Local");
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
        this.snapshot = canStale
          ? { ...this.snapshot, status: "stale", stale: true, detail: "状态过期", error: next.error }
          : next;
        this.emit("updated");
        this.scheduleNext(Math.min(60_000, 5000 * 2 ** (this.failures - 1)));
      } else {
        this.failures = 0;
        if (next.status === "active" || next.status === "idle") this.lastSuccessAt = now;
        else this.lastSuccessAt = 0;
        this.snapshot = next;
        this.emit("updated");
        this.scheduleNext(this.pollMs);
      }
      return this.getSnapshot();
    } catch (err) {
      this.failures = Math.min(this.failures + 1, 4);
      const msg = err instanceof Error ? err.message : String(err);
      const canStale = this.lastSuccessAt > 0 && now - this.lastSuccessAt < this.cacheTtlMs;
      this.snapshot = canStale
        ? { ...this.snapshot, status: "stale", stale: true, detail: "采集过期", error: msg }
        : {
            ...this.snapshot,
            status: "unavailable",
            stale: false,
            detail: "不可用",
            updatedAt: now,
            error: msg,
          };
      this.emit("updated");
      this.scheduleNext(Math.min(60_000, 5000 * 2 ** (this.failures - 1)));
      return this.getSnapshot();
    }
  }
}

export type ExtendedHarnessOptions = LocalHarnessBaseOptions & {
  appDataDir?: string;
  localAppDataDir?: string;
};

// ---------- 1. OpenCode Collector ----------

export class OpenCodeCollector extends BaseExtendedHarnessCollector {
  constructor(options: ExtendedHarnessOptions = {}) {
    super("opencode", "OpenCode", "OPC", "opencode_local", options);
  }

  protected async probeOnce(nowMs: number): Promise<HarnessSnapshot> {
    const dirs = [
      path.join(this.homeDir, ".local", "share", "opencode"),
      path.join(this.homeDir, ".opencode"),
      path.join(this.appDataDir, "opencode"),
      path.join(this.homeDir, ".config", "opencode"),
    ];
    const existingDirs = dirs.filter((d) => fs.existsSync(d));
    const bin =
      this.binaryPathOverride !== undefined
        ? this.binaryPathOverride
        : findBinaryOnPath(
            process.platform === "win32" ? ["opencode.exe", "opencode.cmd"] : ["opencode"],
            [path.join(this.homeDir, ".opencode", "bin", "opencode.exe")],
          );

    if (!bin && existingDirs.length === 0) {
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

    const procs = this.listProcessesFn().filter(
      (p) => p.exeName === "opencode.exe" || p.exeName === "opencode",
    );
    const latestMtime = existingDirs.reduce((acc, d) => Math.max(acc, newestFileMtimeMs(d, 2)), 0);
    const recent = latestMtime > 0 && nowMs - latestMtime <= 45_000;

    if (recent || procs.length > 0) {
      return {
        ...this.snapshot,
        status: "active",
        detail: procs.length > 0 ? `运行中 (${procs.length})` : "会话活跃",
        activeCount: Math.max(1, procs.length),
        updatedAt: nowMs,
        lastSuccessAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    return {
      ...this.snapshot,
      status: "idle",
      detail: "已安装空闲",
      activeCount: 0,
      updatedAt: nowMs,
      lastSuccessAt: nowMs,
      stale: false,
      error: undefined,
    };
  }
}

// ---------- 2. Cursor Collector ----------

export class CursorCollector extends BaseExtendedHarnessCollector {
  constructor(options: ExtendedHarnessOptions = {}) {
    super("cursor", "Cursor", "CUR", "cursor_local", options);
  }

  protected async probeOnce(nowMs: number): Promise<HarnessSnapshot> {
    const cursorUserDir = path.join(this.appDataDir, "Cursor", "User");
    const cursorDotDir = path.join(this.homeDir, ".cursor");
    const bin =
      this.binaryPathOverride !== undefined
        ? this.binaryPathOverride
        : findBinaryOnPath(
            process.platform === "win32" ? ["cursor.exe", "cursor.cmd"] : ["cursor"],
            [path.join(this.localAppDataDir, "Programs", "cursor", "Cursor.exe")],
          );

    const hasDir = fs.existsSync(cursorUserDir) || fs.existsSync(cursorDotDir);
    if (!bin && !hasDir) {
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

    const globalStorage = path.join(cursorUserDir, "globalStorage");
    const stateDb = path.join(globalStorage, "state.vscdb");
    const hasAuthEvidence =
      fs.existsSync(stateDb) ||
      fs.existsSync(path.join(cursorDotDir, "cli-config.json")) ||
      fs.existsSync(path.join(cursorDotDir, "projects"));

    const procs = this.listProcessesFn().filter(
      (p) => p.exeName === "cursor.exe" || p.exeName === "cursor",
    );

    if (!hasAuthEvidence && procs.length === 0) {
      return {
        ...this.snapshot,
        status: "login_required",
        detail: "未初始化/需登录",
        activeCount: 0,
        updatedAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    const latestMtime = Math.max(
      newestFileMtimeMs(globalStorage, 1),
      newestFileMtimeMs(cursorDotDir, 2),
    );
    const recent = latestMtime > 0 && nowMs - latestMtime <= 45_000;

    if (procs.length > 0 && (recent || latestMtime === 0)) {
      return {
        ...this.snapshot,
        status: "active",
        detail: `运行中 (${procs.length})`,
        activeCount: procs.length,
        updatedAt: nowMs,
        lastSuccessAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    if (recent) {
      return {
        ...this.snapshot,
        status: "active",
        detail: "会话活跃",
        activeCount: 1,
        updatedAt: nowMs,
        lastSuccessAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    return {
      ...this.snapshot,
      status: "idle",
      detail: procs.length > 0 ? "进程空闲" : "已安装空闲",
      activeCount: 0,
      updatedAt: nowMs,
      lastSuccessAt: nowMs,
      stale: false,
      error: undefined,
    };
  }
}

// ---------- 3. Windsurf Collector ----------

export class WindsurfCollector extends BaseExtendedHarnessCollector {
  constructor(options: ExtendedHarnessOptions = {}) {
    super("windsurf", "Windsurf", "WSF", "windsurf_local", options);
  }

  protected async probeOnce(nowMs: number): Promise<HarnessSnapshot> {
    const wsUserDir = path.join(this.appDataDir, "Windsurf", "User");
    const codeiumDir = path.join(this.homeDir, ".codeium", "windsurf");
    const bin =
      this.binaryPathOverride !== undefined
        ? this.binaryPathOverride
        : findBinaryOnPath(
            process.platform === "win32" ? ["windsurf.exe", "windsurf.cmd"] : ["windsurf"],
            [path.join(this.localAppDataDir, "Programs", "Windsurf", "Windsurf.exe")],
          );

    const hasDir = fs.existsSync(wsUserDir) || fs.existsSync(codeiumDir);
    if (!bin && !hasDir) {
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

    const globalStorage = path.join(wsUserDir, "globalStorage");
    const hasState =
      fs.existsSync(path.join(globalStorage, "state.vscdb")) ||
      fs.existsSync(path.join(codeiumDir, "cascade")) ||
      fs.existsSync(path.join(codeiumDir, "installation_id"));

    const procs = this.listProcessesFn().filter(
      (p) => p.exeName === "windsurf.exe" || p.exeName === "windsurf",
    );

    if (!hasState && procs.length === 0) {
      return {
        ...this.snapshot,
        status: "login_required",
        detail: "未初始化/需登录",
        activeCount: 0,
        updatedAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    const latestMtime = Math.max(
      newestFileMtimeMs(globalStorage, 1),
      newestFileMtimeMs(codeiumDir, 2),
    );
    const recent = latestMtime > 0 && nowMs - latestMtime <= 45_000;

    if (procs.length > 0 && (recent || latestMtime === 0)) {
      return {
        ...this.snapshot,
        status: "active",
        detail: `运行中 (${procs.length})`,
        activeCount: procs.length,
        updatedAt: nowMs,
        lastSuccessAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    if (recent) {
      return {
        ...this.snapshot,
        status: "active",
        detail: "会话活跃",
        activeCount: 1,
        updatedAt: nowMs,
        lastSuccessAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    return {
      ...this.snapshot,
      status: "idle",
      detail: procs.length > 0 ? "进程空闲" : "已安装空闲",
      activeCount: 0,
      updatedAt: nowMs,
      lastSuccessAt: nowMs,
      stale: false,
      error: undefined,
    };
  }
}
