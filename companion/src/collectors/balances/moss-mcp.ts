import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import type { MossMcpUsageSnapshot } from "../types.js";
import { WindowsCredentialStore, type SecretStore } from "../win32-native.js";
import { validateAuthorizedTargetUrl } from "./jsonpath-balance.js";

/** Strictly separate credential key from MOSS voice `moss-api-key` (DEVELOPMENT_PLAN.md §4.5)! */
export const MOSS_MCP_TOKEN_KEY = "moss-mcp-token";
export const DEFAULT_MOSS_MCP_URL = "https://api.mosi.cn/mcp";

export interface MossMcpCollectorOptions {
  secretStore?: SecretStore;
  endpointUrl?: string;
  pollMs?: number;
  timeoutMs?: number;
  cacheTtlMs?: number;
  fetcher?: (req: {
    url: URL;
    token: string;
    body: Record<string, unknown>;
    timeoutMs: number;
  }) => Promise<{ statusCode: number; body: unknown }>;
}

function defaultPostMcp(req: {
  url: URL;
  token: string;
  body: Record<string, unknown>;
  timeoutMs: number;
}): Promise<{ statusCode: number; body: unknown }> {
  const client = req.url.protocol === "https:" ? https : http;
  const payload = JSON.stringify(req.body);
  return new Promise((resolve, reject) => {
    const httpReq = client.request(
      {
        hostname: req.url.hostname,
        port: req.url.port || (req.url.protocol === "https:" ? 443 : 80),
        path: req.url.pathname + req.url.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${req.token}`,
          "Content-Length": Buffer.byteLength(payload),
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
    httpReq.setTimeout(req.timeoutMs, () => httpReq.destroy(new Error(`MOSS MCP 超时 (${req.timeoutMs} ms)`)));
    httpReq.on("error", reject);
    httpReq.write(payload);
    httpReq.end();
  });
}

function parseMcpGetUsageResponse(body: unknown): {
  summaryText: string;
  rawFields: Record<string, string | number | boolean | null>;
} | null {
  if (!body || typeof body !== "object") return null;
  const root = body as Record<string, unknown>;
  const result = (root["result"] && typeof root["result"] === "object"
    ? root["result"]
    : root) as Record<string, unknown>;

  let structured: Record<string, unknown> | null = null;
  if (result["structuredContent"] && typeof result["structuredContent"] === "object") {
    structured = result["structuredContent"] as Record<string, unknown>;
  } else if (Array.isArray(result["content"])) {
    for (const part of result["content"]) {
      if (part && typeof part === "object" && typeof (part as Record<string, unknown>)["text"] === "string") {
        const txt = String((part as Record<string, unknown>)["text"]).trim();
        try {
          const parsed = JSON.parse(txt);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            structured = parsed as Record<string, unknown>;
            break;
          }
        } catch {
          if (txt) {
            return { summaryText: txt.slice(0, 64), rawFields: { text: txt.slice(0, 128) } };
          }
        }
      }
    }
  } else if (result["usage"] && typeof result["usage"] === "object") {
    structured = result["usage"] as Record<string, unknown>;
  }

  if (!structured) return null;

  const fields: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(structured)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
      fields[k] = v;
    }
  }

  const parts: string[] = [];
  if (fields["balance"] !== undefined) parts.push(`余额:${fields["balance"]}`);
  if (fields["remaining_credits"] !== undefined) parts.push(`余量:${fields["remaining_credits"]}`);
  if (fields["used_duration_ms"] !== undefined) {
    parts.push(`已用:${Math.round(Number(fields["used_duration_ms"]) / 1000)}s`);
  }
  if (fields["total_cost_cny"] !== undefined) parts.push(`费用:¥${fields["total_cost_cny"]}`);
  if (parts.length === 0) {
    const keys = Object.keys(fields).slice(0, 2);
    for (const k of keys) parts.push(`${k}:${fields[k]}`);
  }
  return {
    summaryText: parts.join(" ") || "已同步账户用量",
    rawFields: fields,
  };
}

/**
 * Optional MOSS Official MCP `get_usage` Account Collector (DEVELOPMENT_PLAN.md §4.5 & §6 M4).
 * - Requires independent authorization (`moss-mcp-token` in SecretStore).
 * - Unauthorized or failing state NEVER interferes with MOSS-Live-1.1 voice sessions!
 * - Displayed independently from session-level `MossUsageTracker`.
 */
export class MossMcpUsageCollector extends EventEmitter {
  private readonly secretStore: SecretStore;
  private readonly fetcher: NonNullable<MossMcpCollectorOptions["fetcher"]>;
  private readonly pollMs: number;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;

  private endpointUrl: string;
  private timer: NodeJS.Timeout | null = null;
  private paused = false;
  private inFlight: Promise<MossMcpUsageSnapshot> | null = null;
  private failures = 0;
  private lastSuccessAt = 0;
  private snapshot: MossMcpUsageSnapshot;

  constructor(options: MossMcpCollectorOptions = {}) {
    super();
    this.secretStore = options.secretStore ?? new WindowsCredentialStore();
    this.fetcher = options.fetcher ?? defaultPostMcp;
    this.endpointUrl = options.endpointUrl?.trim() || DEFAULT_MOSS_MCP_URL;
    this.pollMs = Math.max(60_000, options.pollMs ?? 5 * 60_000);
    this.timeoutMs = Math.max(1000, options.timeoutMs ?? 6000);
    this.cacheTtlMs = Math.max(60_000, options.cacheTtlMs ?? 15 * 60_000);

    const auth = this.isAuthorized();
    this.snapshot = {
      status: auth ? "unavailable" : "not_authorized",
      source: "moss_mcp_get_usage",
      endpointUrl: this.endpointUrl,
      updatedAt: 0,
      stale: false,
      authorized: auth,
      summaryText: null,
    };
  }

  isAuthorized(): boolean {
    return Boolean(this.secretStore.get(MOSS_MCP_TOKEN_KEY)?.trim());
  }

  setAuthorization(token: string, endpointUrl?: string): { ok: boolean; error?: string } {
    const targetUrl = endpointUrl?.trim() || this.endpointUrl;
    const check = validateAuthorizedTargetUrl(targetUrl);
    if (!check.ok) return { ok: false, error: check.error };
    const trimmed = token.trim();
    if (!trimmed) return { ok: false, error: "MCP 授权令牌不能为空" };
    if (!this.secretStore.set(MOSS_MCP_TOKEN_KEY, trimmed)) {
      return { ok: false, error: "写入本机凭证库失败" };
    }
    this.endpointUrl = targetUrl;
    this.lastSuccessAt = 0;
    this.failures = 0;
    this.snapshot = {
      status: "unavailable",
      source: "moss_mcp_get_usage",
      endpointUrl: this.endpointUrl,
      updatedAt: Date.now(),
      stale: false,
      authorized: true,
      summaryText: null,
      error: "正在查询 MOSS MCP 账户用量…",
    };
    this.emit("updated");
    if (!this.paused) void this.pollNow();
    return { ok: true };
  }

  clearAuthorization(): void {
    this.secretStore.delete(MOSS_MCP_TOKEN_KEY);
    this.lastSuccessAt = 0;
    this.failures = 0;
    this.snapshot = {
      status: "not_authorized",
      source: "moss_mcp_get_usage",
      endpointUrl: this.endpointUrl,
      updatedAt: Date.now(),
      stale: false,
      authorized: false,
      summaryText: null,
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

  getSnapshot(): MossMcpUsageSnapshot {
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

  pollNow(): Promise<MossMcpUsageSnapshot> {
    if (this.inFlight) return this.inFlight;
    const p = this.runPoll().finally(() => {
      if (this.inFlight === p) this.inFlight = null;
    });
    this.inFlight = p;
    return p;
  }

  private async runPoll(): Promise<MossMcpUsageSnapshot> {
    const now = Date.now();
    const token = this.secretStore.get(MOSS_MCP_TOKEN_KEY)?.trim();
    if (!token) {
      this.lastSuccessAt = 0;
      this.failures = 0;
      this.snapshot = {
        status: "not_authorized",
        source: "moss_mcp_get_usage",
        endpointUrl: this.endpointUrl,
        updatedAt: now,
        stale: false,
        authorized: false,
        summaryText: null,
      };
      this.emit("updated");
      this.scheduleNext(this.pollMs);
      return this.getSnapshot();
    }

    const check = validateAuthorizedTargetUrl(this.endpointUrl);
    if (!check.ok) {
      this.snapshot = {
        ...this.snapshot,
        status: "unavailable",
        updatedAt: now,
        stale: false,
        authorized: true,
        error: check.error,
      };
      this.emit("updated");
      return this.getSnapshot();
    }

    try {
      const res = await this.fetcher({
        url: check.url,
        token,
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_usage", arguments: {} },
        },
        timeoutMs: this.timeoutMs,
      });

      if (res.statusCode === 401 || res.statusCode === 403) {
        this.lastSuccessAt = 0;
        this.failures = 0;
        this.snapshot = {
          status: "not_authorized",
          source: "moss_mcp_get_usage",
          endpointUrl: this.endpointUrl,
          updatedAt: now,
          stale: false,
          authorized: false,
          summaryText: null,
          error: `MCP 授权无效 (HTTP ${res.statusCode})，不影响语音对话`,
        };
        this.emit("updated");
        this.scheduleNext(this.pollMs);
        return this.getSnapshot();
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(`HTTP ${res.statusCode}`);
      }

      const parsed = parseMcpGetUsageResponse(res.body);
      if (!parsed) throw new Error("MCP get_usage 返回结构无法解析");

      this.failures = 0;
      this.lastSuccessAt = now;
      this.snapshot = {
        status: "ok",
        source: "moss_mcp_get_usage",
        endpointUrl: this.endpointUrl,
        updatedAt: now,
        stale: false,
        authorized: true,
        summaryText: parsed.summaryText,
        rawFields: parsed.rawFields,
      };
      this.emit("updated");
      this.scheduleNext(this.pollMs);
      return this.getSnapshot();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.failures = Math.min(this.failures + 1, 5);
      const canStale = this.lastSuccessAt > 0 && now - this.lastSuccessAt < this.cacheTtlMs;
      this.snapshot = canStale
        ? { ...this.snapshot, status: "stale", stale: true, error: msg }
        : {
            ...this.snapshot,
            status: "unavailable",
            updatedAt: now,
            stale: false,
            authorized: true,
            summaryText: null,
            error: msg,
          };
      this.emit("updated");
      this.scheduleNext(Math.min(this.pollMs, 15_000 * 2 ** (this.failures - 1)));
      return this.getSnapshot();
    }
  }
}
