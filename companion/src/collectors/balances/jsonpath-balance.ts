import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import type { CustomBalanceAdapterConfig, CustomBalanceItemSnapshot } from "../types.js";
import { WindowsCredentialStore, type SecretStore } from "../win32-native.js";

const MAX_RESPONSE_BYTES = 64 * 1024;
const BLOCKED_HOSTS = new Set(["169.254.169.254", "metadata.google.internal", "0.0.0.0"]);

export function customBalanceSecretKey(adapterId: string): string {
  const safe = adapterId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
  return `custom-balance-${safe}`;
}

/**
 * Validates that a balance adapter target URL obeys local authorization security boundaries:
 * - Remote endpoints MUST use `https://`.
 * - `http://` is permitted ONLY for loopback (`127.0.0.1`, `localhost`, `[::1]`) local services/tests.
 * - Rejects embedded URL credentials (`user:pass@`), cloud metadata hosts, and non-HTTP schemes.
 */
export function validateAuthorizedTargetUrl(urlStr: string): { ok: true; url: URL; origin: string } | { ok: false; error: string } {
  let u: URL;
  try {
    u = new URL(urlStr.trim());
  } catch {
    return { ok: false, error: "URL 格式无效" };
  }
  if (u.username || u.password) {
    return { ok: false, error: "禁止在 URL 中内嵌凭证，请使用本机凭证库" };
  }
  const host = u.hostname.toLowerCase();
  if (!host || BLOCKED_HOSTS.has(host)) {
    return { ok: false, error: `目标主机不允许访问: ${host || "(空)"}` };
  }
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (u.protocol === "http:" && !isLoopback) {
    return { ok: false, error: "远程余额接口必须使用 HTTPS（仅回环 127.0.0.1 允许 HTTP）" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    return { ok: false, error: `不支持的协议: ${u.protocol}` };
  }
  return { ok: true, url: u, origin: u.origin };
}

/**
 * Safe, non-eval JSONPath evaluator supporting:
 * - Root `$`
 * - Dot properties `$.a.b.c`
 * - Quoted bracket properties `$['a-b']["c"]`
 * - Array index `$.items[0].total`
 * - Simple equality filter `$.balance_infos[?(@.currency=='CNY')].total_balance`
 */
export function evaluateJsonPath(data: unknown, expr: string): unknown {
  const trimmed = expr.trim();
  if (!trimmed || !trimmed.startsWith("$")) return undefined;

  let cur: unknown = data;
  let i = 1;
  while (i < trimmed.length && cur !== undefined && cur !== null) {
    const ch = trimmed[i]!;
    if (ch === ".") {
      i++;
      const start = i;
      while (i < trimmed.length && /[A-Za-z0-9_$:-]/.test(trimmed[i]!)) i++;
      const key = trimmed.slice(start, i);
      if (!key) return undefined;
      if (typeof cur !== "object" || Array.isArray(cur)) return undefined;
      if (!Object.prototype.hasOwnProperty.call(cur, key)) return undefined;
      cur = (cur as Record<string, unknown>)[key];
      continue;
    }
    if (ch === "[") {
      const close = trimmed.indexOf("]", i + 1);
      if (close < 0) return undefined;
      const inner = trimmed.slice(i + 1, close).trim();
      i = close + 1;

      // Filter expression: ?(@.field=='VALUE') or ?(@.field=="VALUE")
      const filterMatch = /^\?\(\s*@\.([A-Za-z0-9_$-]+)\s*==\s*(['"])(.*?)\2\s*\)$/.exec(inner);
      if (filterMatch) {
        if (!Array.isArray(cur)) return undefined;
        const field = filterMatch[1]!;
        const want = filterMatch[3]!;
        cur = cur.find(
          (item) =>
            item &&
            typeof item === "object" &&
            Object.prototype.hasOwnProperty.call(item, field) &&
            String((item as Record<string, unknown>)[field] ?? "") === want,
        );
        continue;
      }

      // Quoted property: ['foo'] or ["foo"]
      const quoteMatch = /^(['"])(.*)\1$/.exec(inner);
      if (quoteMatch) {
        if (typeof cur !== "object" || Array.isArray(cur)) return undefined;
        const qKey = quoteMatch[2]!;
        if (!Object.prototype.hasOwnProperty.call(cur, qKey)) return undefined;
        cur = (cur as Record<string, unknown>)[qKey];
        continue;
      }

      // Numeric array index
      if (/^\d+$/.test(inner)) {
        if (!Array.isArray(cur)) return undefined;
        cur = cur[Number(inner)];
        continue;
      }
      return undefined;
    }
    return undefined;
  }

  return cur;
}

export type CustomBalanceFetcher = (req: {
  url: URL;
  method: "GET" | "POST";
  headers: Record<string, string>;
  timeoutMs: number;
}) => Promise<{ statusCode: number; body: unknown }>;

function defaultFetchJson(req: {
  url: URL;
  method: "GET" | "POST";
  headers: Record<string, string>;
  timeoutMs: number;
}): Promise<{ statusCode: number; body: unknown }> {
  const client = req.url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const httpReq = client.request(
      {
        hostname: req.url.hostname,
        port: req.url.port || (req.url.protocol === "https:" ? 443 : 80),
        path: req.url.pathname + req.url.search,
        method: req.method,
        headers: {
          Accept: "application/json",
          ...req.headers,
        },
      },
      (res) => {
        // Strictly reject redirects so bound credentials can NEVER leak to a different host!
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          reject(new Error(`禁止跨源/重定向 (HTTP ${res.statusCode})`));
          return;
        }
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (raw.length + chunk.length <= MAX_RESPONSE_BYTES) raw += chunk;
        });
        res.on("end", () => {
          let parsed: unknown = null;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch {
            reject(new Error("响应不是有效 JSON"));
            return;
          }
          resolve({ statusCode: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    httpReq.setTimeout(req.timeoutMs, () => httpReq.destroy(new Error(`超时 (${req.timeoutMs} ms)`)));
    httpReq.on("error", reject);
    httpReq.end();
  });
}

export interface CustomBalanceManagerOptions {
  secretStore?: SecretStore;
  initialConfigs?: CustomBalanceAdapterConfig[];
  fetcher?: CustomBalanceFetcher;
  cacheTtlMs?: number;
}

interface AdapterRuntime {
  config: CustomBalanceAdapterConfig;
  snapshot: CustomBalanceItemSnapshot;
  timer: NodeJS.Timeout | null;
  inFlight: Promise<CustomBalanceItemSnapshot> | null;
  failures: number;
  lastSuccessAt: number;
}

/**
 * Manages locally-authorized configurable JSONPath balance adapters (DEVELOPMENT_PLAN.md §6 M4).
 * - Credentials stay strictly in PC SecretStore, bound to `authorizedOrigin`.
 * - Any target URL origin change invalidates the old credential binding until explicitly re-authorized!
 * - Each adapter runs on its own isolated timer/timeout/backoff and NEVER affects other collectors.
 */
export class CustomBalanceManager extends EventEmitter {
  private readonly secretStore: SecretStore;
  private readonly fetcher: CustomBalanceFetcher;
  private readonly cacheTtlMs: number;
  private readonly runtimes = new Map<string, AdapterRuntime>();
  private started = false;
  private paused = false;

  constructor(options: CustomBalanceManagerOptions = {}) {
    super();
    this.secretStore = options.secretStore ?? new WindowsCredentialStore();
    this.fetcher = options.fetcher ?? defaultFetchJson;
    this.cacheTtlMs = Math.max(60_000, options.cacheTtlMs ?? 15 * 60_000);
    for (const cfg of options.initialConfigs ?? []) {
      this.registerInternal(cfg);
    }
  }

  private registerInternal(cfg: CustomBalanceAdapterConfig): { ok: boolean; error?: string } {
    const check = validateAuthorizedTargetUrl(cfg.url);
    if (!check.ok) return { ok: false, error: check.error };
    const id = cfg.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
    if (!id) return { ok: false, error: "适配器 ID 不能为空" };
    if (!cfg.valueJsonPath.trim().startsWith("$")) {
      return { ok: false, error: "valueJsonPath 必须以 $ 开头" };
    }

    const prev = this.runtimes.get(id);
    if (prev?.timer) {
      clearTimeout(prev.timer);
      prev.timer = null;
    }

    const normalized: CustomBalanceAdapterConfig = {
      ...cfg,
      id,
      name: (cfg.name || id).trim().slice(0, 24),
      method: cfg.method === "POST" ? "POST" : "GET",
      authHeaderName: (cfg.authHeaderName || "Authorization").replace(/[\r\n:]/g, "").trim() || "Authorization",
      authPrefix: cfg.authPrefix ?? "Bearer ",
      pollMs: Math.max(30_000, Math.min(3_600_000, cfg.pollMs ?? 5 * 60_000)),
      timeoutMs: Math.max(500, Math.min(15_000, cfg.timeoutMs ?? 5000)),
      authorizedOrigin: cfg.authorizedOrigin || check.origin,
    };

    const hasCred = Boolean(this.secretStore.get(customBalanceSecretKey(id))?.trim());
    const rt: AdapterRuntime = {
      config: normalized,
      timer: null,
      inFlight: null,
      failures: 0,
      lastSuccessAt: 0,
      snapshot: {
        id,
        name: normalized.name,
        status: hasCred ? "unavailable" : "not_configured",
        source: `jsonpath:${id}`,
        urlOrigin: check.origin,
        updatedAt: 0,
        stale: false,
        configured: hasCred,
        value: null,
        currency: normalized.fixedCurrency ?? "",
        unitLabel: normalized.unitLabel,
      },
    };
    this.runtimes.set(id, rt);
    if (this.started && !this.paused && normalized.enabled) {
      void this.pollOne(id);
    }
    return { ok: true };
  }

  /**
   * Adds or updates a locally authorized balance adapter + optional credential in SecretStore.
   * If target origin changed without supplying a new credential, clears the old credential binding!
   */
  upsertAdapter(
    cfg: CustomBalanceAdapterConfig,
    apiKey?: string,
  ): { ok: boolean; error?: string; config?: CustomBalanceAdapterConfig } {
    const check = validateAuthorizedTargetUrl(cfg.url);
    if (!check.ok) return { ok: false, error: check.error };
    const id = cfg.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
    if (!id) return { ok: false, error: "适配器 ID 不能为空" };

    const prev = this.runtimes.get(id);
    const originChanged = prev && prev.config.authorizedOrigin && prev.config.authorizedOrigin !== check.origin;

    if (apiKey !== undefined && apiKey.trim()) {
      const saved = this.secretStore.set(customBalanceSecretKey(id), apiKey.trim());
      if (!saved) return { ok: false, error: "写入本机系统凭证库失败" };
    } else if (originChanged) {
      // Security boundary: NEVER reuse a credential bound to an old host on a new host!
      this.secretStore.delete(customBalanceSecretKey(id));
    }

    const res = this.registerInternal({ ...cfg, id, authorizedOrigin: check.origin });
    if (!res.ok) return res;
    this.emit("updated");
    return { ok: true, config: structuredClone(this.runtimes.get(id)!.config) };
  }

  removeAdapter(id: string): boolean {
    const rt = this.runtimes.get(id);
    if (!rt) return false;
    if (rt.timer) clearTimeout(rt.timer);
    this.runtimes.delete(id);
    this.secretStore.delete(customBalanceSecretKey(id));
    this.emit("updated");
    return true;
  }

  getConfigs(): CustomBalanceAdapterConfig[] {
    return Array.from(this.runtimes.values()).map((r) => structuredClone(r.config));
  }

  getSnapshots(): CustomBalanceItemSnapshot[] {
    return Array.from(this.runtimes.values()).map((r) => ({ ...r.snapshot }));
  }

  start(): void {
    this.started = true;
    this.paused = false;
    for (const [id, rt] of this.runtimes) {
      if (rt.config.enabled && !rt.timer) {
        void this.pollOne(id);
      }
    }
  }

  pause(): void {
    this.paused = true;
    for (const rt of this.runtimes.values()) {
      if (rt.timer) {
        clearTimeout(rt.timer);
        rt.timer = null;
      }
    }
  }

  resume(): void {
    if (!this.started) {
      this.start();
      return;
    }
    this.paused = false;
    for (const [id, rt] of this.runtimes) {
      if (rt.config.enabled && !rt.timer) {
        void this.pollOne(id);
      }
    }
  }

  stop(): void {
    this.started = false;
    this.pause();
  }

  activeTimerCount(): number {
    let n = 0;
    for (const rt of this.runtimes.values()) {
      if (rt.timer) n++;
    }
    return n;
  }

  async pollAll(): Promise<CustomBalanceItemSnapshot[]> {
    const ids = Array.from(this.runtimes.keys());
    await Promise.allSettled(ids.map((id) => this.pollOne(id)));
    return this.getSnapshots();
  }

  private scheduleNext(rt: AdapterRuntime, delayMs: number): void {
    if (this.paused || !this.started || !rt.config.enabled) return;
    if (rt.timer) clearTimeout(rt.timer);
    rt.timer = setTimeout(() => {
      rt.timer = null;
      void this.pollOne(rt.config.id);
    }, delayMs);
    rt.timer.unref?.();
  }

  pollOne(id: string): Promise<CustomBalanceItemSnapshot> {
    const rt = this.runtimes.get(id);
    if (!rt) {
      return Promise.reject(new Error(`Unknown balance adapter: ${id}`));
    }
    if (rt.inFlight) return rt.inFlight;
    const p = this.runPollOne(rt).finally(() => {
      if (rt.inFlight === p) rt.inFlight = null;
    });
    rt.inFlight = p;
    return p;
  }

  private async runPollOne(rt: AdapterRuntime): Promise<CustomBalanceItemSnapshot> {
    const now = Date.now();
    const cfg = rt.config;
    const check = validateAuthorizedTargetUrl(cfg.url);
    if (!check.ok) {
      rt.snapshot = {
        ...rt.snapshot,
        status: "unavailable",
        updatedAt: now,
        stale: false,
        error: check.error,
      };
      this.emit("updated");
      return { ...rt.snapshot };
    }

    // Enforce authorized origin binding before ever reading or attaching the stored credential!
    if (cfg.authorizedOrigin && cfg.authorizedOrigin !== check.origin) {
      rt.snapshot = {
        ...rt.snapshot,
        status: "login_required",
        updatedAt: now,
        stale: false,
        configured: false,
        value: null,
        error: "目标源变更，请重新授权凭证",
      };
      this.emit("updated");
      return { ...rt.snapshot };
    }

    const secret = this.secretStore.get(customBalanceSecretKey(cfg.id))?.trim();
    if (!secret) {
      rt.lastSuccessAt = 0;
      rt.failures = 0;
      rt.snapshot = {
        ...rt.snapshot,
        status: "not_configured",
        updatedAt: now,
        stale: false,
        configured: false,
        value: null,
        error: undefined,
      };
      this.emit("updated");
      this.scheduleNext(rt, cfg.pollMs ?? 300_000);
      return { ...rt.snapshot };
    }

    try {
      const headers: Record<string, string> = {};
      headers[cfg.authHeaderName || "Authorization"] = `${cfg.authPrefix ?? "Bearer "}${secret}`;

      const res = await this.fetcher({
        url: check.url,
        method: cfg.method ?? "GET",
        headers,
        timeoutMs: cfg.timeoutMs ?? 5000,
      });

      if (res.statusCode === 401 || res.statusCode === 403) {
        rt.lastSuccessAt = 0;
        rt.failures = 0;
        rt.snapshot = {
          ...rt.snapshot,
          status: "login_required",
          updatedAt: now,
          stale: false,
          configured: true,
          value: null,
          error: `凭证被拒 (HTTP ${res.statusCode})`,
        };
        this.emit("updated");
        this.scheduleNext(rt, cfg.pollMs ?? 300_000);
        return { ...rt.snapshot };
      }

      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(`HTTP ${res.statusCode}`);
      }

      const rawVal = evaluateJsonPath(res.body, cfg.valueJsonPath);
      if (rawVal === undefined || rawVal === null || typeof rawVal === "object") {
        throw new Error(`JSONPath 未命中标量值: ${cfg.valueJsonPath}`);
      }
      const valStr = typeof rawVal === "number" ? String(Number(rawVal.toFixed(4))) : String(rawVal).trim();
      let currency = cfg.fixedCurrency ?? "";
      if (cfg.currencyJsonPath) {
        const cVal = evaluateJsonPath(res.body, cfg.currencyJsonPath);
        if (typeof cVal === "string" && cVal.trim()) currency = cVal.trim().toUpperCase();
      }

      rt.failures = 0;
      rt.lastSuccessAt = now;
      rt.snapshot = {
        ...rt.snapshot,
        status: "ok",
        updatedAt: now,
        stale: false,
        configured: true,
        value: valStr,
        currency,
        error: undefined,
      };
      this.emit("updated");
      this.scheduleNext(rt, cfg.pollMs ?? 300_000);
      return { ...rt.snapshot };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      rt.failures = Math.min(rt.failures + 1, 5);
      const canStale = rt.lastSuccessAt > 0 && now - rt.lastSuccessAt < this.cacheTtlMs;
      rt.snapshot = canStale
        ? { ...rt.snapshot, status: "stale", stale: true, error: msg }
        : {
            ...rt.snapshot,
            status: "unavailable",
            updatedAt: now,
            stale: false,
            configured: true,
            value: null,
            error: msg,
          };
      this.emit("updated");
      const backoff = Math.min(cfg.pollMs ?? 300_000, 15_000 * 2 ** (rt.failures - 1));
      this.scheduleNext(rt, backoff);
      return { ...rt.snapshot };
    }
  }
}
