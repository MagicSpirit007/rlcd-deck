import { EventEmitter } from "node:events";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import type { MossStatusSnapshot } from "../collectors/types.js";
import { WindowsCredentialStore, type SecretStore } from "../collectors/win32-native.js";
import { parseMossUsageObject } from "./moss-provider.js";
import type { MossSessionUsageRecord, MossUsageDetail, MossUsageStatus } from "./types.js";

export const MOSS_CRED_KEY = "moss-api-key";
export const MOSS_API_BASE_DEFAULT = "https://api.mosi.cn";

/**
 * Standard reference pricing (CNY) from platform.moss.cn/docs/reference/moss-live-usage:
 *  - audio active: 0.25 CNY/min
 *  - video active: 0.40 CNY/min
 *  - standby audio: 0.05 CNY/min
 *  - standby audio+video: 0.08 CNY/min
 *  - web search: 0.02 CNY/call
 * Strictly displayed as an ESTIMATE; final settlement is governed by platform billing statement.
 */
export function estimateMossCostCny(usage: MossUsageDetail): number {
  const cny =
    (usage.audio_duration_ms / 60_000) * 0.25 +
    (usage.video_duration_ms / 60_000) * 0.4 +
    (usage.standby_audio_duration_ms / 60_000) * 0.05 +
    (usage.standby_audio_and_video_duration_ms / 60_000) * 0.08 +
    usage.web_search_count * 0.02;
  return Number(cny.toFixed(4));
}

export interface MossUsageFetchResult {
  statusCode: number;
  body: unknown;
}

export interface MossUsageTrackerOptions {
  dataDir: string;
  secretStore?: SecretStore;
  allowEnvFallback?: boolean;
  apiBaseUrl?: string;
  timeoutMs?: number;
  reconcileBaseDelayMs?: number;
  maxReconcileAttempts?: number;
  fetchUsage?: (apiKey: string, url: string, timeoutMs: number) => Promise<MossUsageFetchResult>;
}

function defaultFetchMossUsage(
  apiKey: string,
  urlStr: string,
  timeoutMs: number,
): Promise<MossUsageFetchResult> {
  const url = new URL(urlStr);
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    return Promise.reject(new Error("MOSS usage endpoint requires HTTPS"));
  }
  return new Promise((resolve, reject) => {
    const req = https.get(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (raw.length < 64 * 1024) raw += chunk;
        });
        res.on("end", () => {
          let parsed: unknown = null;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch {
            parsed = raw;
          }
          resolve({ statusCode: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error("MOSS usage query timeout")));
    req.on("error", reject);
  });
}

interface PersistedUsageFile {
  schema: number;
  billingAlert402: boolean;
  billingAlertMessage?: string;
  sessions: MossSessionUsageRecord[];
}

/**
 * Manages MOSS API key (Windows Credential Manager) and per-session usage accounting:
 *  - Stores ONE cumulative snapshot record per `sessionId` (NEVER double-counts receipts + queries!).
 *  - Reconciles missing `session.closed` receipts via `GET /v1/sessions/{session_id}/usage`.
 *  - Keeps `pending` status and re-queries later; NEVER records 0 when usage cannot be fetched.
 *  - Tracks HTTP 402 billing alerts and stops automatic retries until user intervenes.
 */
export class MossUsageTracker extends EventEmitter {
  private readonly filePath: string;
  private readonly secretStore: SecretStore;
  private readonly allowEnvFallback: boolean;
  private readonly apiBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly reconcileBaseDelayMs: number;
  private readonly maxReconcileAttempts: number;
  private readonly fetchFn: (
    apiKey: string,
    url: string,
    timeoutMs: number,
  ) => Promise<MossUsageFetchResult>;

  private readonly sessions = new Map<string, MossSessionUsageRecord>();
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private billingAlert402 = false;
  private billingAlertMessage?: string;
  private activeSessionId: string | null = null;
  private updatedAt = Date.now();
  private stopped = false;

  constructor(options: MossUsageTrackerOptions) {
    super();
    fs.mkdirSync(options.dataDir, { recursive: true });
    this.filePath = path.join(options.dataDir, "moss-usage.json");
    this.secretStore = options.secretStore ?? new WindowsCredentialStore();
    this.allowEnvFallback = options.allowEnvFallback !== false;
    this.apiBaseUrl = (options.apiBaseUrl ?? MOSS_API_BASE_DEFAULT).replace(/\/+$/, "");
    this.timeoutMs = Math.max(1000, options.timeoutMs ?? 8000);
    this.reconcileBaseDelayMs = Math.max(50, options.reconcileBaseDelayMs ?? 3000);
    this.maxReconcileAttempts = Math.max(1, options.maxReconcileAttempts ?? 5);
    this.fetchFn = options.fetchUsage ?? defaultFetchMossUsage;

    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<PersistedUsageFile>;
      this.billingAlert402 = Boolean(parsed.billingAlert402);
      this.billingAlertMessage =
        typeof parsed.billingAlertMessage === "string" ? parsed.billingAlertMessage : undefined;
      if (Array.isArray(parsed.sessions)) {
        for (const rec of parsed.sessions) {
          if (rec && typeof rec.sessionId === "string" && rec.sessionId) {
            this.sessions.set(rec.sessionId, { ...rec });
          }
        }
      }
    } catch {
      // keep empty state on corrupt file
    }
  }

  private persistAtomic(): void {
    if (this.stopped) return;
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) return;
    const payload: PersistedUsageFile = {
      schema: 1,
      billingAlert402: this.billingAlert402,
      billingAlertMessage: this.billingAlertMessage,
      sessions: Array.from(this.sessions.values())
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, 100),
    };
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup race
      }
    }
  }

  readApiKey(): string | null {
    const stored = this.secretStore.get(MOSS_CRED_KEY)?.trim();
    if (stored) return stored;
    if (!this.allowEnvFallback) return null;
    const env = (process.env["MOSS_API_KEY"] ?? process.env["MOSI_API_KEY"])?.trim();
    return env || null;
  }

  isConfigured(): boolean {
    return this.readApiKey() !== null;
  }

  setApiKey(rawKey: string): boolean {
    const trimmed = rawKey.trim();
    if (!trimmed) return false;
    const ok = this.secretStore.set(MOSS_CRED_KEY, trimmed);
    if (!ok) return false;
    // Updating key clears prior 402 billing lock
    this.billingAlert402 = false;
    this.billingAlertMessage = undefined;
    this.updatedAt = Date.now();
    this.persistAtomic();
    this.emit("updated");
    return true;
  }

  clearApiKey(): void {
    this.secretStore.delete(MOSS_CRED_KEY);
    this.billingAlert402 = false;
    this.billingAlertMessage = undefined;
    this.updatedAt = Date.now();
    this.persistAtomic();
    this.emit("updated");
  }

  setBillingAlert402(message: string): void {
    this.billingAlert402 = true;
    this.billingAlertMessage = message || "HTTP 402: 计费失败或余额不足，已停止自动重试";
    this.cancelAllRetryTimers();
    this.updatedAt = Date.now();
    this.persistAtomic();
    this.emit("updated");
  }

  clearBillingAlert402(): void {
    this.billingAlert402 = false;
    this.billingAlertMessage = undefined;
    this.updatedAt = Date.now();
    this.persistAtomic();
    this.emit("updated");
  }

  isBillingBlocked402(): boolean {
    return this.billingAlert402;
  }

  getBillingAlertMessage(): string | undefined {
    return this.billingAlertMessage;
  }

  recordSessionStarted(sessionId: string): void {
    if (!sessionId) return;
    this.activeSessionId = sessionId;
    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.usageStatus = "in_progress";
      existing.endedAt = null;
    } else {
      this.sessions.set(sessionId, {
        sessionId,
        startedAt: Date.now(),
        endedAt: null,
        localDurationMs: 0,
        usageStatus: "in_progress",
        usage: null,
        estimatedCostCny: null,
        receiptReceived: false,
        reconcileAttempts: 0,
        lastQueryAt: null,
      });
    }
    this.updatedAt = Date.now();
    this.persistAtomic();
    this.emit("updated");
  }

  /**
   * Called when a MOSS voice session finishes (gracefully or via abnormal drop).
   * - If `session.closed.data.usage` receipt arrived on a fresh single-connection session,
   *   records that snapshot as confirmed.
   * - If receipt was missed, marks `pending` (NEVER 0!) and schedules `GET /v1/sessions/{id}/usage`.
   */
  recordSessionEnded(
    sessionId: string | null,
    localDurationMs: number,
    closedReceiptUsage: MossUsageDetail | null,
    options?: { autoReconcile?: boolean },
  ): MossSessionUsageRecord | null {
    if (this.activeSessionId === sessionId) {
      this.activeSessionId = null;
    }
    if (!sessionId) return null;

    const now = Date.now();
    const rec: MossSessionUsageRecord = this.sessions.get(sessionId) ?? {
      sessionId,
      startedAt: Math.max(0, now - Math.max(0, localDurationMs)),
      endedAt: now,
      localDurationMs: Math.max(0, Math.round(localDurationMs)),
      usageStatus: "pending",
      usage: null,
      estimatedCostCny: null,
      receiptReceived: false,
      reconcileAttempts: 0,
      lastQueryAt: null,
    };

    rec.endedAt = now;
    rec.localDurationMs = Math.max(rec.localDurationMs, Math.max(0, Math.round(localDurationMs)));

    if (closedReceiptUsage) {
      // Replace snapshot (do NOT add to prior query snapshot!)
      rec.usage = { ...closedReceiptUsage };
      rec.estimatedCostCny = estimateMossCostCny(closedReceiptUsage);
      rec.receiptReceived = true;
      rec.usageStatus = "confirmed";
      rec.lastError = undefined;
      this.cancelRetryTimer(sessionId);
    } else {
      // Missing receipt: NEVER record 0! Mark pending and schedule reconciliation.
      if (rec.usageStatus !== "confirmed") {
        rec.usageStatus = "pending";
      }
      if (options?.autoReconcile !== false && !this.billingAlert402 && !this.stopped) {
        this.scheduleReconcile(sessionId, this.reconcileBaseDelayMs);
      }
    }

    this.sessions.set(sessionId, rec);
    this.updatedAt = now;
    this.persistAtomic();
    this.emit("updated");
    return { ...rec };
  }

  /**
   * Reconciles a session's cumulative usage via `GET /v1/sessions/{session_id}/usage`.
   * Strictly REPLACES (never adds!) the session's cumulative snapshot so repeated queries
   * can NEVER double-count usage.
   */
  async reconcileSession(sessionId: string): Promise<MossSessionUsageRecord | null> {
    if (!sessionId) return null;
    this.cancelRetryTimer(sessionId);

    const rec = this.sessions.get(sessionId);
    if (!rec) return null;

    const apiKey = this.readApiKey();
    if (!apiKey) {
      rec.lastError = "未配置 MOSS API Key";
      if (!rec.usage) rec.usageStatus = "unconfirmed";
      this.persistAtomic();
      this.emit("updated");
      return { ...rec };
    }

    const url = `${this.apiBaseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/usage`;
    rec.reconcileAttempts += 1;
    rec.lastQueryAt = Date.now();

    try {
      const res = await this.fetchFn(apiKey, url, this.timeoutMs);
      if (this.stopped) return null;
      if (res.statusCode === 402) {
        this.setBillingAlert402("查询用量返回 HTTP 402：计费失败或余额不足");
        rec.lastError = "HTTP 402";
        this.persistAtomic();
        this.emit("updated");
        return { ...rec };
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(`HTTP ${res.statusCode}`);
      }

      const body = (res.body && typeof res.body === "object"
        ? res.body
        : {}) as Record<string, unknown>;
      const rawStatus = String(body["usage_status"] ?? "").trim();
      const parsedUsage = parseMossUsageObject(body["usage"]);
      if (!parsedUsage) {
        throw new Error("用量响应缺少 usage 对象");
      }

      // CRITICAL: Replace cumulative snapshot — NEVER add to previous usage or session.closed receipt!
      rec.usage = parsedUsage;
      rec.estimatedCostCny = estimateMossCostCny(parsedUsage);
      rec.lastError = undefined;

      if (rawStatus === "confirmed") {
        rec.usageStatus = "confirmed";
      } else if (rawStatus === "pending") {
        rec.usageStatus = "pending";
        if (!this.stopped && !this.billingAlert402 && rec.reconcileAttempts < this.maxReconcileAttempts) {
          const delay = this.reconcileBaseDelayMs * Math.min(8, 2 ** (rec.reconcileAttempts - 1));
          this.scheduleReconcile(sessionId, delay);
        }
      } else if (rawStatus === "in_progress") {
        rec.usageStatus = "in_progress";
      } else {
        rec.usageStatus = "pending";
      }
    } catch (err) {
      if (this.stopped) return null;
      rec.lastError = err instanceof Error ? err.message : String(err);
      // NEVER fabricate 0 usage on fetch failure! Keep previous snapshot or null + pending/unconfirmed.
      if (rec.usageStatus !== "confirmed") {
        if (!this.stopped && !this.billingAlert402 && rec.reconcileAttempts < this.maxReconcileAttempts) {
          rec.usageStatus = "pending";
          const delay = this.reconcileBaseDelayMs * Math.min(8, 2 ** (rec.reconcileAttempts - 1));
          this.scheduleReconcile(sessionId, delay);
        } else {
          rec.usageStatus = "unconfirmed";
        }
      }
    }

    this.updatedAt = Date.now();
    this.persistAtomic();
    this.emit("updated");
    return { ...rec };
  }

  async reconcileAllPending(): Promise<MossSessionUsageRecord[]> {
    const pendingIds = Array.from(this.sessions.values())
      .filter((s) => s.usageStatus === "pending" || s.usageStatus === "unconfirmed")
      .map((s) => s.sessionId);
    const out: MossSessionUsageRecord[] = [];
    for (const id of pendingIds) {
      const r = await this.reconcileSession(id);
      if (r) out.push(r);
    }
    return out;
  }

  private scheduleReconcile(sessionId: string, delayMs: number): void {
    this.cancelRetryTimer(sessionId);
    const timer = setTimeout(() => {
      this.retryTimers.delete(sessionId);
      if (!this.stopped && !this.billingAlert402) {
        void this.reconcileSession(sessionId);
      }
    }, delayMs);
    timer.unref?.();
    this.retryTimers.set(sessionId, timer);
  }

  private cancelRetryTimer(sessionId: string): void {
    const t = this.retryTimers.get(sessionId);
    if (t) {
      clearTimeout(t);
      this.retryTimers.delete(sessionId);
    }
  }

  private cancelAllRetryTimers(): void {
    for (const t of this.retryTimers.values()) clearTimeout(t);
    this.retryTimers.clear();
  }

  stop(): void {
    this.stopped = true;
    this.cancelAllRetryTimers();
  }

  getSessionRecord(sessionId: string): MossSessionUsageRecord | null {
    const rec = this.sessions.get(sessionId);
    return rec ? structuredClone(rec) : null;
  }

  getAllSessions(): MossSessionUsageRecord[] {
    return Array.from(this.sessions.values())
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((s) => structuredClone(s));
  }

  getStatusSnapshot(voiceState?: string): MossStatusSnapshot {
    const configured = this.isConfigured();
    const list = Array.from(this.sessions.values());
    let confirmedDurationMs = 0;
    let localEstimatedDurationMs = 0;
    let estimatedCostCny = 0;
    let pendingCount = 0;
    let unconfirmedCount = 0;

    for (const s of list) {
      if (s.usage) {
        confirmedDurationMs += s.usage.total_duration_ms;
        estimatedCostCny += s.estimatedCostCny ?? estimateMossCostCny(s.usage);
      } else {
        localEstimatedDurationMs += s.localDurationMs;
      }
      if (s.usageStatus === "pending") pendingCount += 1;
      if (s.usageStatus === "unconfirmed") unconfirmedCount += 1;
    }

    let status: MossStatusSnapshot["status"];
    let label: string;
    if (this.billingAlert402) {
      status = "billing_402";
      label = "402 余额不足/计费失败";
    } else if (!configured) {
      status = "not_configured";
      label = "未配置 MOSS Key";
    } else if (this.activeSessionId || (voiceState && voiceState !== "idle" && voiceState !== "error")) {
      status = "active";
      label = `通话中 (${voiceState || "live"})`;
    } else if (pendingCount > 0) {
      status = "pending";
      label = `待确认 (${pendingCount} 笔)`;
    } else if (unconfirmedCount > 0) {
      status = "unconfirmed";
      label = `未确认 (${unconfirmedCount} 笔)`;
    } else {
      status = "ready";
      label = list.length > 0 ? "已确认" : "已就绪 (长按BOOT)";
    }

    return {
      status,
      label,
      source: "moss_live_1_1",
      updatedAt: this.updatedAt,
      configured,
      billingAlert402: this.billingAlert402,
      billingAlertMessage: this.billingAlertMessage,
      sessionCount: list.length,
      confirmedDurationMs,
      localEstimatedDurationMs,
      estimatedCostCny: Number(estimatedCostCny.toFixed(4)),
      pendingCount,
      unconfirmedCount,
      walletBalanceNote: "余额见 MOSS 账单",
    };
  }
}
