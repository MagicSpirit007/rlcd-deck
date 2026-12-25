import { spawn, type ChildProcessByStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CodexQuotaSnapshot, HarnessSnapshot } from "../types.js";
import { listRunningProcesses, type RunningProcessInfo } from "../win32-native.js";

export interface CodexCollectorOptions {
  codexHome?: string;
  codexExecutable?: string | null;
  pollMs?: number;
  cacheTtlMs?: number;
  rpcTimeoutMs?: number;
  enableAppServer?: boolean;
  listProcesses?: () => RunningProcessInfo[];
  checkAuthAvailable?: () => boolean;
}

interface PendingRpc {
  resolve: (val: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Pure filesystem binary resolution (ZERO subprocesses — never calls where.exe / cmd.exe!).
 */
export function findCodexExecutable(override?: string | null): string | null {
  if (override !== undefined) return override;
  const envBin = process.env["CODEX_BIN"]?.trim();
  if (envBin && fs.existsSync(envBin)) return envBin;

  const candidates: string[] = [];
  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"] ?? path.join(os.homedir(), "AppData", "Local");
    const appData = process.env["APPDATA"] ?? path.join(os.homedir(), "AppData", "Roaming");
    candidates.push(
      path.join(localAppData, "Programs", "OpenAI", "Codex", "bin", "codex.exe"),
      path.join(appData, "npm", "codex.cmd"),
    );
    const pathEnv = process.env["PATH"] ?? "";
    for (const dir of pathEnv.split(path.delimiter)) {
      if (!dir) continue;
      candidates.push(path.join(dir, "codex.exe"), path.join(dir, "codex.cmd"));
    }
  } else {
    const pathEnv = process.env["PATH"] ?? "";
    for (const dir of pathEnv.split(path.delimiter)) {
      if (!dir) continue;
      candidates.push(path.join(dir, "codex"));
    }
  }

  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Boolean auth presence check ONLY — never returns or logs secret tokens.
 */
export function checkCodexAuthPresent(codexHome: string): boolean {
  if (process.env["OPENAI_API_KEY"]?.trim()) return true;
  const authPath = path.join(codexHome, "auth.json");
  try {
    if (!fs.existsSync(authPath)) return false;
    const raw = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, unknown>;
    return Boolean(raw["OPENAI_API_KEY"] || raw["tokens"]);
  } catch {
    return false;
  }
}

export function parseCodexRateLimitsResult(result: Record<string, unknown>): {
  shortRemainingPercent: number | null;
  weekRemainingPercent: number | null;
  shortResetsAtMs: number | null;
  weekResetsAtMs: number | null;
} {
  const byId = result["rateLimitsByLimitId"];
  let limits: Record<string, unknown> | null = null;
  if (byId && typeof byId === "object" && !Array.isArray(byId)) {
    const codexBucket = (byId as Record<string, unknown>)["codex"];
    if (codexBucket && typeof codexBucket === "object") {
      limits = codexBucket as Record<string, unknown>;
    }
  }
  if (!limits) {
    const rl = result["rateLimits"];
    if (rl && typeof rl === "object") {
      limits = rl as Record<string, unknown>;
    } else if ("primary" in result || "secondary" in result) {
      limits = result;
    }
  }

  type WindowEntry = { rem: number; resetMs: number | null };
  let shortWin: WindowEntry | null = null;
  let weekWin: WindowEntry | null = null;
  const unknown: WindowEntry[] = [];

  for (const key of ["primary", "secondary"] as const) {
    const w = limits?.[key];
    if (!w || typeof w !== "object") continue;
    const rec = w as Record<string, unknown>;
    if (typeof rec["usedPercent"] !== "number") continue;
    const rem = Math.max(0, Math.min(100, Math.round(100 - rec["usedPercent"])));
    const resetsAtRaw = rec["resetsAt"];
    let resetMs: number | null = null;
    if (typeof resetsAtRaw === "number" && Number.isFinite(resetsAtRaw)) {
      resetMs = resetsAtRaw > 1e12 ? resetsAtRaw : Math.round(resetsAtRaw * 1000);
    } else if (typeof resetsAtRaw === "string") {
      const parsed = Date.parse(resetsAtRaw);
      if (Number.isFinite(parsed)) resetMs = parsed;
    }
    const dur = typeof rec["windowDurationMins"] === "number" ? rec["windowDurationMins"] : null;
    const entry: WindowEntry = { rem, resetMs };
    if (dur === null) {
      unknown.push(entry);
    } else if (dur < 24 * 60) {
      shortWin = entry;
    } else {
      weekWin = entry;
    }
  }
  if (!shortWin && unknown.length > 0) shortWin = unknown.shift() ?? null;
  if (!weekWin && unknown.length > 0) weekWin = unknown.shift() ?? null;

  return {
    shortRemainingPercent: shortWin ? shortWin.rem : null,
    weekRemainingPercent: weekWin ? weekWin.rem : null,
    shortResetsAtMs: shortWin ? shortWin.resetMs : null,
    weekResetsAtMs: weekWin ? weekWin.resetMs : null,
  };
}

/**
 * Controlled persistent Codex collector (DEVELOPMENT_PLAN.md §3):
 * - Spawns at most ONE persistent `codex app-server --stdio` for account/rateLimits/read
 *   and subscribes to pushed `account/rateLimits/updated` notifications (never respawns per poll!).
 * - Reads local lifecycle markers strictly read-only via built-in `node:sqlite` without selecting message text.
 * - Cleanly stops child process and timers on pause/stop/shutdown.
 */
export class CodexCollector extends EventEmitter {
  private readonly codexHome: string;
  private readonly explicitExe: string | null | undefined;
  private readonly pollMs: number;
  private readonly cacheTtlMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly enableAppServer: boolean;
  private readonly listProcessesFn: () => RunningProcessInfo[];
  private readonly checkAuthFn: () => boolean;

  private pollTimer: NodeJS.Timeout | null = null;
  private paused = false;
  private inFlightPromise: Promise<{ harness: HarnessSnapshot; quota: CodexQuotaSnapshot }> | null = null;
  private failures = 0;

  // Controlled single persistent app-server process
  private child: ChildProcessByStdio<Writable, Readable, null> | null = null;
  private childReady = false;
  private childInitializing = false;
  private stdoutBuf = "";
  private nextRpcId = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private lastAccountKey = "";
  private lastQuotaSuccessAt = 0;

  private harness: HarnessSnapshot;
  private quota: CodexQuotaSnapshot;

  constructor(options: CodexCollectorOptions = {}) {
    super();
    this.codexHome =
      options.codexHome ??
      process.env["CODEX_HOME"] ??
      path.join(os.homedir(), ".codex");
    this.explicitExe = options.codexExecutable;
    this.pollMs = Math.max(5000, options.pollMs ?? 30_000);
    this.cacheTtlMs = Math.max(15_000, options.cacheTtlMs ?? 120_000);
    this.rpcTimeoutMs = Math.max(1000, options.rpcTimeoutMs ?? 10_000);
    this.enableAppServer = options.enableAppServer !== false;
    this.listProcessesFn = options.listProcesses ?? listRunningProcesses;
    this.checkAuthFn = options.checkAuthAvailable ?? (() => checkCodexAuthPresent(this.codexHome));

    this.harness = {
      id: "codex",
      label: "Codex",
      shortLabel: "CDX",
      status: "unavailable",
      detail: "待检测",
      activeCount: 0,
      source: "codex_local",
      updatedAt: 0,
      lastSuccessAt: 0,
      stale: false,
    };

    this.quota = {
      status: "unavailable",
      source: "codex_app_server",
      updatedAt: 0,
      stale: false,
      shortRemainingPercent: null,
      weekRemainingPercent: null,
      shortResetsAtMs: null,
      weekResetsAtMs: null,
    };
  }

  start(): void {
    this.paused = false;
    if (this.pollTimer) return;
    void this.pollNow();
  }

  pause(): void {
    this.paused = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.stopAppServer();
  }

  resume(): void {
    if (!this.paused && this.pollTimer) return;
    this.paused = false;
    void this.pollNow();
  }

  stop(): void {
    this.pause();
  }

  activeTimerCount(): number {
    return this.pollTimer ? 1 : 0;
  }

  getManagedChildPid(): number | null {
    return this.child && !this.child.killed && this.child.exitCode === null
      ? (this.child.pid ?? null)
      : null;
  }

  private scheduleNext(delayMs: number): void {
    if (this.paused) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollNow();
    }, delayMs);
    this.pollTimer.unref?.();
  }

  private stopAppServer(): void {
    this.childReady = false;
    this.childInitializing = false;
    for (const [, p] of this.pendingRpcs) {
      clearTimeout(p.timer);
      p.reject(new Error("codex app-server stopped"));
    }
    this.pendingRpcs.clear();
    this.stdoutBuf = "";

    const proc = this.child;
    this.child = null;
    if (!proc) return;
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    const forceKill = setTimeout(() => {
      if (proc.exitCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }, 1500);
    forceKill.unref?.();
  }

  private sendRpc(method: string, params: unknown, timeoutMs = this.rpcTimeoutMs): Promise<Record<string, unknown>> {
    const proc = this.child;
    if (!proc || proc.exitCode !== null || proc.killed) {
      return Promise.reject(new Error("codex app-server not running"));
    }
    const id = this.nextRpcId++;
    const line = JSON.stringify({ id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`codex RPC timeout: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingRpcs.set(id, { resolve, reject, timer });
      proc.stdin.write(line, "utf8", (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingRpcs.delete(id);
          reject(err);
        }
      });
    });
  }

  private sendNotification(method: string, params?: unknown): void {
    const proc = this.child;
    if (!proc || proc.exitCode !== null || proc.killed) return;
    const msg = params === undefined ? { method } : { method, params };
    try {
      proc.stdin.write(JSON.stringify(msg) + "\n", "utf8");
    } catch {
      // ignore
    }
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuf += chunk;
    let nl = this.stdoutBuf.indexOf("\n");
    while (nl >= 0) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (line) this.handleJsonRpcLine(line);
      nl = this.stdoutBuf.indexOf("\n");
    }
  }

  private handleJsonRpcLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to our request
    if (typeof msg["id"] === "number") {
      const pending = this.pendingRpcs.get(msg["id"]);
      if (pending) {
        this.pendingRpcs.delete(msg["id"]);
        clearTimeout(pending.timer);
        if (msg["error"]) {
          pending.reject(new Error(JSON.stringify(msg["error"])));
        } else {
          const res = msg["result"];
          pending.resolve(res && typeof res === "object" ? (res as Record<string, unknown>) : {});
        }
      }
      return;
    }

    // Server-pushed rate limit updates (account/rateLimits/updated)
    if (msg["method"] === "account/rateLimits/updated" && msg["params"] && typeof msg["params"] === "object") {
      const parsed = parseCodexRateLimitsResult(msg["params"] as Record<string, unknown>);
      const now = Date.now();
      this.lastQuotaSuccessAt = now;
      this.quota = {
        ...this.quota,
        status: "ok",
        source: "codex_app_server_push",
        updatedAt: now,
        stale: false,
        ...parsed,
        error: undefined,
      };
      this.emit("updated");
    }
  }

  private async ensureAppServerReady(executable: string): Promise<void> {
    if (this.child && this.child.exitCode === null && !this.child.killed && this.childReady) {
      return;
    }
    if (this.childInitializing) {
      throw new Error("codex app-server already initializing");
    }

    this.stopAppServer();
    if (this.paused) throw new Error("collector paused");
    this.childInitializing = true;
    try {
      const proc = spawn(executable, ["app-server", "--stdio"], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        shell: executable.toLowerCase().endsWith(".cmd"),
      });
      this.child = proc;
      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (d: string) => this.handleStdoutChunk(d));
      proc.on("exit", () => {
        if (this.child === proc) {
          this.child = null;
          this.childReady = false;
          for (const [, p] of this.pendingRpcs) {
            clearTimeout(p.timer);
            p.reject(new Error("codex app-server exited"));
          }
          this.pendingRpcs.clear();
        }
      });
      proc.on("error", () => {
        if (this.child === proc) {
          this.child = null;
          this.childReady = false;
        }
      });

      await this.sendRpc(
        "initialize",
        {
          clientInfo: {
            name: "rlcd-deck-companion",
            title: "rlcd-deck Companion",
            version: "0.2.0",
          },
          capabilities: { experimentalApi: true },
        },
        this.rpcTimeoutMs,
      );
      this.sendNotification("initialized");
      this.childReady = true;
    } finally {
      this.childInitializing = false;
    }
  }

  /**
   * Read local Codex activity state strictly read-only (never selects message content).
   */
  private detectLocalActivity(nowMs: number, exeInstalled: boolean, authOk: boolean): HarnessSnapshot {
    if (!exeInstalled && !fs.existsSync(this.codexHome)) {
      return {
        ...this.harness,
        status: "not_installed",
        detail: "未安装",
        activeCount: 0,
        source: "codex_local",
        updatedAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    if (!authOk) {
      return {
        ...this.harness,
        status: "login_required",
        detail: "需要登录 Codex",
        activeCount: 0,
        source: "codex_auth",
        updatedAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    const ownPid = this.getManagedChildPid();
    const procs = this.listProcessesFn();
    const externalCodexPids = procs.filter(
      (p) => (p.exeName === "codex.exe" || p.exeName === "codex") && p.pid !== ownPid && p.ppid !== process.pid,
    );

    if (externalCodexPids.length === 0) {
      return {
        ...this.harness,
        status: "idle",
        detail: "已登录 · 空闲",
        activeCount: 0,
        source: "codex_process",
        updatedAt: nowMs,
        lastSuccessAt: nowMs,
        stale: false,
        error: undefined,
      };
    }

    // Inspect read-only SQLite lifecycle events (turn/started vs turn/completed) without touching message bodies
    const logsDb = path.join(this.codexHome, "logs_2.sqlite");
    if (fs.existsSync(logsDb)) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(logsDb, { readOnly: true });
        const cutoffSec = Math.floor(nowMs / 1000) - 6 * 3600;
        const rows = db
          .prepare(
            `SELECT ts, process_uuid,
                    CASE WHEN feedback_log_body LIKE 'app-server event: turn/started %'
                         THEN 'start' ELSE 'end' END AS ev
             FROM logs
             WHERE ts >= ? AND target = 'codex_app_server::outgoing_message'
               AND (feedback_log_body LIKE 'app-server event: turn/started %'
                    OR feedback_log_body LIKE 'app-server event: turn/completed %')
             ORDER BY ts DESC, id DESC LIMIT 500`,
          )
          .all(cutoffSec) as Array<{ ts: number; process_uuid: string; ev: string }>;

        const livePidSet = new Set(externalCodexPids.map((p) => p.pid));
        const pendingByUuid = new Map<string, number>();
        for (let i = rows.length - 1; i >= 0; i--) {
          const row = rows[i]!;
          const m = /^pid:(\d+):/.exec(String(row.process_uuid ?? ""));
          if (!m || !livePidSet.has(Number(m[1]))) continue;
          const prev = pendingByUuid.get(row.process_uuid) ?? 0;
          pendingByUuid.set(row.process_uuid, row.ev === "start" ? prev + 1 : Math.max(0, prev - 1));
        }
        let activeCount = 0;
        for (const v of pendingByUuid.values()) activeCount += v;
        if (activeCount > 0) {
          return {
            ...this.harness,
            status: "active",
            detail: `执行中 (${activeCount})`,
            activeCount,
            source: "codex_lifecycle",
            updatedAt: nowMs,
            lastSuccessAt: nowMs,
            stale: false,
            error: undefined,
          };
        }
      } catch {
        // Ignore transient SQLite lock/schema differences
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    }

    // Fallback: check recent thread_history_1.sqlite mtime while codex.exe is running
    try {
      const histPath = path.join(this.codexHome, "thread_history_1.sqlite-wal");
      const fallbackPath = fs.existsSync(histPath)
        ? histPath
        : path.join(this.codexHome, "thread_history_1.sqlite");
      if (fs.existsSync(fallbackPath)) {
        const st = fs.statSync(fallbackPath);
        if (nowMs - st.mtimeMs <= 20_000) {
          return {
            ...this.harness,
            status: "active",
            detail: "活跃中",
            activeCount: 1,
            source: "codex_store",
            updatedAt: nowMs,
            lastSuccessAt: nowMs,
            stale: false,
            error: undefined,
          };
        }
      }
    } catch {
      // ignore
    }

    return {
      ...this.harness,
      status: "idle",
      detail: `在线空闲 (${externalCodexPids.length})`,
      activeCount: 0,
      source: "codex_process",
      updatedAt: nowMs,
      lastSuccessAt: nowMs,
      stale: false,
      error: undefined,
    };
  }

  pollNow(): Promise<{ harness: HarnessSnapshot; quota: CodexQuotaSnapshot }> {
    if (this.inFlightPromise) return this.inFlightPromise;
    const p = this.runPoll().finally(() => {
      if (this.inFlightPromise === p) this.inFlightPromise = null;
    });
    this.inFlightPromise = p;
    return p;
  }

  private async runPoll(): Promise<{ harness: HarnessSnapshot; quota: CodexQuotaSnapshot }> {
    const now = Date.now();
    try {
      const executable = findCodexExecutable(this.explicitExe);
      const authOk = this.checkAuthFn();

      this.harness = this.detectLocalActivity(now, executable !== null, authOk);

      if (!executable) {
        this.stopAppServer();
        this.lastQuotaSuccessAt = 0;
        this.quota = {
          status: "not_installed",
          source: "codex_app_server",
          updatedAt: now,
          stale: false,
          shortRemainingPercent: null,
          weekRemainingPercent: null,
          shortResetsAtMs: null,
          weekResetsAtMs: null,
        };
        this.emit("updated");
        this.scheduleNext(this.pollMs);
        return { harness: this.getHarnessSnapshot(), quota: this.getQuotaSnapshot() };
      }

      if (!authOk) {
        this.stopAppServer();
        this.lastQuotaSuccessAt = 0;
        this.lastAccountKey = "";
        this.quota = {
          status: "login_required",
          source: "codex_auth",
          updatedAt: now,
          stale: false,
          shortRemainingPercent: null,
          weekRemainingPercent: null,
          shortResetsAtMs: null,
          weekResetsAtMs: null,
          error: "请登录 Codex",
        };
        this.emit("updated");
        this.scheduleNext(this.pollMs);
        return { harness: this.getHarnessSnapshot(), quota: this.getQuotaSnapshot() };
      }

      if (!this.enableAppServer) {
        this.emit("updated");
        this.scheduleNext(this.pollMs);
        return { harness: this.getHarnessSnapshot(), quota: this.getQuotaSnapshot() };
      }

      try {
        await this.ensureAppServerReady(executable);
        const acctRes = await this.sendRpc("account/read", { refreshToken: false }, this.rpcTimeoutMs);
        const account = acctRes["account"];
        if (!account || typeof account !== "object") {
          this.lastQuotaSuccessAt = 0;
          this.lastAccountKey = "";
          this.harness = {
            ...this.harness,
            status: "login_required",
            detail: "需要登录 Codex",
            source: "codex_app_server",
            updatedAt: now,
          };
          this.quota = {
            status: "login_required",
            source: "codex_app_server",
            updatedAt: now,
            stale: false,
            shortRemainingPercent: null,
            weekRemainingPercent: null,
            shortResetsAtMs: null,
            weekResetsAtMs: null,
          };
          this.emit("updated");
          this.scheduleNext(this.pollMs);
          return { harness: this.getHarnessSnapshot(), quota: this.getQuotaSnapshot() };
        }

        // Detect account switching: clear old quota values immediately (DEVELOPMENT_PLAN.md §4.6)
        const acctObj = account as Record<string, unknown>;
        const acctKey = String(acctObj["id"] ?? acctObj["email"] ?? acctObj["type"] ?? "signed_in");
        if (this.lastAccountKey && this.lastAccountKey !== acctKey) {
          this.lastQuotaSuccessAt = 0;
          this.quota = {
            status: "unavailable",
            source: "codex_app_server",
            updatedAt: now,
            stale: false,
            shortRemainingPercent: null,
            weekRemainingPercent: null,
            shortResetsAtMs: null,
            weekResetsAtMs: null,
          };
        }
        this.lastAccountKey = acctKey;

        const rlRes = await this.sendRpc("account/rateLimits/read", null, this.rpcTimeoutMs);
        const parsed = parseCodexRateLimitsResult(rlRes);

        this.failures = 0;
        this.lastQuotaSuccessAt = now;
        this.quota = {
          status: "ok",
          source: "codex_app_server",
          updatedAt: now,
          stale: false,
          ...parsed,
          accountHint: typeof acctObj["planType"] === "string" ? acctObj["planType"] : undefined,
        };
        this.emit("updated");
        this.scheduleNext(this.pollMs);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isLoginErr = /login|auth|unauthoriz|account/i.test(msg);
        if (isLoginErr) {
          this.lastQuotaSuccessAt = 0;
          this.quota = {
            status: "login_required",
            source: "codex_app_server",
            updatedAt: now,
            stale: false,
            shortRemainingPercent: null,
            weekRemainingPercent: null,
            shortResetsAtMs: null,
            weekResetsAtMs: null,
            error: msg,
          };
          this.emit("updated");
          this.scheduleNext(this.pollMs);
        } else {
          this.failures = Math.min(this.failures + 1, 4);
          const canStale =
            this.lastQuotaSuccessAt > 0 &&
            now - this.lastQuotaSuccessAt < this.cacheTtlMs &&
            (this.quota.shortRemainingPercent !== null || this.quota.weekRemainingPercent !== null);
          if (canStale) {
            this.quota = {
              ...this.quota,
              status: "stale",
              stale: true,
              error: msg,
            };
          } else {
            this.quota = {
              status: "unavailable",
              source: "codex_app_server",
              updatedAt: now,
              stale: false,
              shortRemainingPercent: null,
              weekRemainingPercent: null,
              shortResetsAtMs: null,
              weekResetsAtMs: null,
              error: msg,
            };
          }
          this.emit("updated");
          const backoffMs = Math.min(this.pollMs, 5000 * 2 ** (this.failures - 1));
          this.scheduleNext(backoffMs);
        }
      }

      return { harness: this.getHarnessSnapshot(), quota: this.getQuotaSnapshot() };
    } catch {
      return { harness: this.getHarnessSnapshot(), quota: this.getQuotaSnapshot() };
    }
  }

  getHarnessSnapshot(): HarnessSnapshot {
    return { ...this.harness };
  }

  getQuotaSnapshot(): CodexQuotaSnapshot {
    return { ...this.quota };
  }
}
