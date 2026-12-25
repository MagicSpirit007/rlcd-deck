import { EventEmitter } from "node:events";
import https from "node:https";
import type { CurrencyBalance, DeepSeekBalanceSnapshot } from "../types.js";
import { WindowsCredentialStore, type SecretStore } from "../win32-native.js";

export const DEEPSEEK_CRED_KEY = "deepseek-api-key";

export interface DeepSeekBalanceOptions {
  secretStore?: SecretStore;
  allowEnvFallback?: boolean;
  baseUrl?: string;
  pollMs?: number;
  cacheTtlMs?: number;
  timeoutMs?: number;
  fetchBalance?: (apiKey: string, url: string, timeoutMs: number) => Promise<{
    statusCode: number;
    body: unknown;
  }>;
}

function defaultFetchDeepSeek(
  apiKey: string,
  urlStr: string,
  timeoutMs: number,
): Promise<{ statusCode: number; body: unknown }> {
  const url = new URL(urlStr);
  if (url.protocol !== "https:") {
    return Promise.reject(new Error("DeepSeek balance endpoint requires HTTPS"));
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
    req.setTimeout(timeoutMs, () => req.destroy(new Error("DeepSeek balance timeout")));
    req.on("error", reject);
  });
}

export function parseDeepSeekBalancePayload(body: unknown): {
  ok: true;
  isAvailable: boolean;
  balances: CurrencyBalance[];
} | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "响应非 JSON 对象" };
  }
  const obj = body as Record<string, unknown>;
  const isAvailable = Boolean(obj["is_available"]);
  const infos = obj["balance_infos"];
  if (infos !== undefined && !Array.isArray(infos)) {
    return { ok: false, error: "balance_infos 格式无效" };
  }

  const balances: CurrencyBalance[] = [];
  for (const item of Array.isArray(infos) ? infos : []) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const currency = String(rec["currency"] ?? "").trim().toUpperCase();
    const total = String(rec["total_balance"] ?? "").trim();
    if (!currency || !total) continue;
    balances.push({
      currency,
      totalBalance: total,
      grantedBalance:
        rec["granted_balance"] !== undefined ? String(rec["granted_balance"]).trim() : undefined,
      toppedUpBalance:
        rec["topped_up_balance"] !== undefined ? String(rec["topped_up_balance"]).trim() : undefined,
    });
  }

  return { ok: true, isAvailable, balances };
}

/**
 * DeepSeek official API balance collector (GET https://api.deepseek.com/user/balance).
 * - API key stays strictly inside Windows Credential Manager on PC (never in plaintext JSON or ESP32).
 * - Explicitly distinguishes: not_configured, zero balance (status="ok" with 0.00),
 *   empty balance_infos, multi-currency balances, stale cache, and unavailable.
 */
export class DeepSeekBalanceCollector extends EventEmitter {
  private readonly secretStore: SecretStore;
  private readonly allowEnvFallback: boolean;
  private readonly endpointUrl: string;
  private readonly pollMs: number;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly fetchFn: (
    apiKey: string,
    url: string,
    timeoutMs: number,
  ) => Promise<{ statusCode: number; body: unknown }>;

  private timer: NodeJS.Timeout | null = null;
  private paused = false;
  private inFlightPromise: Promise<DeepSeekBalanceSnapshot> | null = null;
  private failures = 0;
  private lastSuccessAt = 0;
  private snapshot: DeepSeekBalanceSnapshot;

  constructor(options: DeepSeekBalanceOptions = {}) {
    super();
    this.secretStore = options.secretStore ?? new WindowsCredentialStore();
    this.allowEnvFallback = options.allowEnvFallback !== false;
    const base = (options.baseUrl ?? "https://api.deepseek.com").replace(/\/+$/, "").replace(/\/v1$/, "");
    this.endpointUrl = `${base}/user/balance`;
    this.pollMs = Math.max(30_000, options.pollMs ?? 5 * 60_000);
    this.cacheTtlMs = Math.max(60_000, options.cacheTtlMs ?? 15 * 60_000);
    this.timeoutMs = Math.max(1000, options.timeoutMs ?? 6000);
    this.fetchFn = options.fetchBalance ?? defaultFetchDeepSeek;

    const configured = this.readApiKey() !== null;
    this.snapshot = {
      status: configured ? "unavailable" : "not_configured",
      source: "deepseek_api",
      updatedAt: 0,
      stale: false,
      configured,
      isAvailable: null,
      balances: [],
    };
  }

  private readApiKey(): string | null {
    const stored = this.secretStore.get(DEEPSEEK_CRED_KEY)?.trim();
    if (stored) return stored;
    if (!this.allowEnvFallback) return null;
    const env = process.env["DEEPSEEK_API_KEY"]?.trim();
    return env || null;
  }

  isConfigured(): boolean {
    return this.readApiKey() !== null;
  }

  /**
   * Save new API key into PC secure credential store and immediately invalidate old cached balance.
   */
  setApiKey(rawKey: string): boolean {
    const trimmed = rawKey.trim();
    if (!trimmed) return false;
    const ok = this.secretStore.set(DEEPSEEK_CRED_KEY, trimmed);
    if (!ok) return false;
    // Clear old balance immediately when switching account/key (DEVELOPMENT_PLAN.md §4.6)
    this.lastSuccessAt = 0;
    this.failures = 0;
    this.snapshot = {
      status: "unavailable",
      source: "deepseek_api",
      updatedAt: Date.now(),
      stale: false,
      configured: true,
      isAvailable: null,
      balances: [],
      error: "正在查询新凭证余额...",
    };
    this.emit("updated");
    if (!this.paused) void this.pollNow();
    return true;
  }

  clearApiKey(): void {
    this.secretStore.delete(DEEPSEEK_CRED_KEY);
    this.lastSuccessAt = 0;
    this.failures = 0;
    this.snapshot = {
      status: "not_configured",
      source: "deepseek_api",
      updatedAt: Date.now(),
      stale: false,
      configured: false,
      isAvailable: null,
      balances: [],
    };
    this.emit("updated");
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

  private scheduleNext(delayMs: number): void {
    if (this.paused) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pollNow();
    }, delayMs);
    this.timer.unref?.();
  }

  pollNow(): Promise<DeepSeekBalanceSnapshot> {
    if (this.inFlightPromise) return this.inFlightPromise;
    const p = this.runPoll().finally(() => {
      if (this.inFlightPromise === p) this.inFlightPromise = null;
    });
    this.inFlightPromise = p;
    return p;
  }

  private async runPoll(): Promise<DeepSeekBalanceSnapshot> {
    const now = Date.now();
    try {
      const apiKey = this.readApiKey();
      if (!apiKey) {
        this.lastSuccessAt = 0;
        this.failures = 0;
        this.snapshot = {
          status: "not_configured",
          source: "deepseek_api",
          updatedAt: now,
          stale: false,
          configured: false,
          isAvailable: null,
          balances: [],
        };
        this.emit("updated");
        this.scheduleNext(this.pollMs);
        return this.getSnapshot();
      }

      const res = await this.fetchFn(apiKey, this.endpointUrl, this.timeoutMs);
      if (res.statusCode === 401 || res.statusCode === 403) {
        this.lastSuccessAt = 0;
        this.failures = 0;
        this.snapshot = {
          status: "login_required",
          source: "deepseek_api",
          updatedAt: now,
          stale: false,
          configured: true,
          isAvailable: null,
          balances: [],
          error: `凭证无效 (HTTP ${res.statusCode})`,
        };
        this.emit("updated");
        this.scheduleNext(this.pollMs);
        return this.getSnapshot();
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(`HTTP ${res.statusCode}`);
      }

      const parsed = parseDeepSeekBalancePayload(res.body);
      if (!parsed.ok) {
        throw new Error(parsed.error);
      }

      this.failures = 0;
      this.lastSuccessAt = now;
      this.snapshot = {
        status: "ok",
        source: "deepseek_api",
        updatedAt: now,
        stale: false,
        configured: true,
        isAvailable: parsed.isAvailable,
        balances: parsed.balances,
      };
      this.emit("updated");
      this.scheduleNext(this.pollMs);
      return this.getSnapshot();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.failures = Math.min(this.failures + 1, 5);
      const canStale = this.lastSuccessAt > 0 && now - this.lastSuccessAt < this.cacheTtlMs;
      if (canStale) {
        this.snapshot = {
          ...this.snapshot,
          status: "stale",
          stale: true,
          error: msg,
        };
      } else {
        this.snapshot = {
          status: "unavailable",
          source: "deepseek_api",
          updatedAt: now,
          stale: false,
          configured: true,
          isAvailable: null,
          balances: [],
          error: msg,
        };
      }
      this.emit("updated");
      const backoffMs = Math.min(this.pollMs, 15_000 * 2 ** (this.failures - 1));
      this.scheduleNext(backoffMs);
      return this.getSnapshot();
    }
  }

  getSnapshot(): DeepSeekBalanceSnapshot {
    return {
      ...this.snapshot,
      balances: this.snapshot.balances.map((b) => ({ ...b })),
    };
  }
}
