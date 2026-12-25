import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AgyQuotaGroup, AgyQuotaSnapshot, HarnessSnapshot, QuotaWindow } from "../types.js";

export interface AgyEndpoint {
  host: string;
  port: number;
  csrfToken: string;
  pid: number;
}

export interface AgyCollectorOptions {
  homeDir?: string;
  pollMs?: number;
  cacheTtlMs?: number;
  rpcTimeoutMs?: number;
  allowEnvEndpoint?: boolean;
  isPidAlive?: (pid: number) => boolean;
  postRpc?: (ep: AgyEndpoint, method: string, body: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function defaultPostLsRpc(
  endpoint: AgyEndpoint,
  methodName: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<unknown> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: endpoint.host || "127.0.0.1",
        port: endpoint.port,
        path: `/exa.language_server_pb.LanguageServerService/${methodName}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          "x-codeium-csrf-token": endpoint.csrfToken,
        },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (raw.length < 256 * 1024) raw += chunk;
        });
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(raw));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("AGY LS RPC timeout"));
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function normalizeBucket(raw: unknown): QuotaWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const fracRaw =
    typeof b["remainingFraction"] === "number"
      ? b["remainingFraction"]
      : Number(b["remainingFraction"]);
  const frac = Number.isFinite(fracRaw) ? Math.max(0, Math.min(1, fracRaw)) : 1;
  const resetTime = typeof b["resetTime"] === "string" ? b["resetTime"] : undefined;
  const resetsAtMs = resetTime ? Date.parse(resetTime) : NaN;
  return {
    remainingPercent: Number((frac * 100).toFixed(1)),
    resetTime,
    resetsAtMs: Number.isFinite(resetsAtMs) ? resetsAtMs : null,
  };
}

function deriveShortGroupName(displayName: string): string {
  const name = displayName.trim();
  if (/gemini/i.test(name)) return "Gemini";
  if (/claude/i.test(name) && /gpt/i.test(name)) return "Claude/GPT";
  if (/claude/i.test(name)) return "Claude";
  return name.replace(/\s*models$/i, "") || "Model";
}

export function normalizeAgyQuotaSummary(rpcJson: unknown): {
  groups: AgyQuotaGroup[];
  defaultGroupIndex: number;
} | null {
  if (!rpcJson || typeof rpcJson !== "object") return null;
  const root = rpcJson as Record<string, unknown>;
  const resp = (root["response"] && typeof root["response"] === "object"
    ? root["response"]
    : root) as Record<string, unknown>;
  const rawGroups = Array.isArray(resp["groups"]) ? resp["groups"] : [];
  if (rawGroups.length === 0) return null;

  const groups: AgyQuotaGroup[] = rawGroups.map((item, idx) => {
    const g = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const displayName = String(g["displayName"] ?? `Group ${idx + 1}`);
    const buckets = Array.isArray(g["buckets"]) ? g["buckets"] : [];
    const fiveHourRaw = buckets.find((x) => {
      const b = x as Record<string, unknown>;
      return (
        String(b["window"] ?? "").toLowerCase() === "5h" ||
        /5h/i.test(String(b["bucketId"] ?? ""))
      );
    });
    const weeklyRaw = buckets.find((x) => {
      const b = x as Record<string, unknown>;
      return (
        String(b["window"] ?? "").toLowerCase() === "weekly" ||
        /weekly/i.test(String(b["bucketId"] ?? ""))
      );
    });
    return {
      id:
        displayName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || `group-${idx}`,
      displayName,
      shortName: deriveShortGroupName(displayName),
      fiveHour: normalizeBucket(fiveHourRaw),
      weekly: normalizeBucket(weeklyRaw),
    };
  });

  let defaultGroupIndex = groups.findIndex((g) => /gemini/i.test(g.displayName));
  if (defaultGroupIndex < 0) defaultGroupIndex = 0;
  return { groups, defaultGroupIndex };
}

export class AgyCollector extends EventEmitter {
  private readonly homeDir: string;
  private readonly pollMs: number;
  private readonly cacheTtlMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly allowEnvEndpoint: boolean;
  private readonly isPidAliveFn: (pid: number) => boolean;
  private readonly postRpcFn: (
    ep: AgyEndpoint,
    method: string,
    body: Record<string, unknown>,
    timeoutMs: number,
  ) => Promise<unknown>;

  private timer: NodeJS.Timeout | null = null;
  private paused = false;
  private inFlightPromise: Promise<{ harness: HarnessSnapshot; quota: AgyQuotaSnapshot }> | null = null;
  private failures = 0;
  private cachedEndpoint: AgyEndpoint | null = null;
  private lastQuotaSuccessAt = 0;
  private lastHarnessSuccessAt = 0;

  private harness: HarnessSnapshot;
  private quota: AgyQuotaSnapshot;

  constructor(options: AgyCollectorOptions = {}) {
    super();
    this.homeDir = options.homeDir ?? os.homedir();
    this.pollMs = Math.max(5000, options.pollMs ?? 20_000);
    this.cacheTtlMs = Math.max(15_000, options.cacheTtlMs ?? 120_000);
    this.rpcTimeoutMs = Math.max(500, options.rpcTimeoutMs ?? 2000);
    this.allowEnvEndpoint = options.allowEnvEndpoint !== false;
    this.isPidAliveFn = options.isPidAlive ?? defaultIsPidAlive;
    this.postRpcFn = options.postRpc ?? defaultPostLsRpc;

    this.harness = {
      id: "agy",
      label: "Antigravity",
      shortLabel: "AGY",
      status: "unavailable",
      detail: "待检测",
      activeCount: 0,
      source: "agy_daemon",
      updatedAt: 0,
      lastSuccessAt: 0,
      stale: false,
    };

    this.quota = {
      status: "unavailable",
      source: "agy_ls",
      updatedAt: 0,
      stale: false,
      groups: [],
      defaultGroupIndex: 0,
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

  private scheduleNext(delayMs: number): void {
    if (this.paused) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pollNow();
    }, delayMs);
    this.timer.unref?.();
  }

  private listCandidateEndpoints(): { installed: boolean; endpoints: AgyEndpoint[] } {
    const agyDir = path.join(this.homeDir, ".gemini", "antigravity");
    const daemonDir = path.join(agyDir, "daemon");
    const endpoints: AgyEndpoint[] = [];

    if (this.cachedEndpoint && (!this.cachedEndpoint.pid || this.isPidAliveFn(this.cachedEndpoint.pid))) {
      endpoints.push(this.cachedEndpoint);
    } else {
      this.cachedEndpoint = null;
    }

    if (this.allowEnvEndpoint) {
      const envAddr = String(process.env["ANTIGRAVITY_LS_ADDRESS"] ?? "").trim();
      const envToken = String(process.env["ANTIGRAVITY_CSRF_TOKEN"] ?? "").trim();
      if (envAddr && envToken) {
        const clean = envAddr.replace(/^https?:\/\//i, "");
        const [host, portStr] = clean.split(":");
        const port = Number(portStr ?? 0);
        if (host && (host === "127.0.0.1" || host === "localhost") && port > 0) {
          endpoints.push({ host, port, csrfToken: envToken, pid: 0 });
        }
      }
    }

    const installed = fs.existsSync(agyDir) || endpoints.length > 0;
    if (!fs.existsSync(daemonDir)) {
      return { installed, endpoints };
    }

    try {
      const files = fs
        .readdirSync(daemonDir)
        .filter((f) => /^hub_\d+\.json$/i.test(f))
        .map((f) => {
          const full = path.join(daemonDir, f);
          let mtimeMs = 0;
          try {
            mtimeMs = fs.statSync(full).mtimeMs || 0;
          } catch {
            // ignore
          }
          return { full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (const item of files) {
        try {
          const parsed = JSON.parse(fs.readFileSync(item.full, "utf8")) as Record<string, unknown>;
          const port = Number(parsed["httpPort"] ?? 0);
          const csrfToken = String(parsed["csrfToken"] ?? "").trim();
          const pid = Number(parsed["pid"] ?? 0);
          if (!port || !csrfToken) continue;
          if (pid && !this.isPidAliveFn(pid)) continue;
          if (!endpoints.some((e) => e.port === port && e.pid === pid)) {
            endpoints.push({ host: "127.0.0.1", port, csrfToken, pid });
          }
        } catch {
          // ignore malformed hub json
        }
      }
    } catch {
      // ignore
    }

    return { installed, endpoints };
  }

  /**
   * Check transcript.jsonl mtime metadata ONLY (never reads or forwards conversation bodies or tokens).
   */
  private detectRecentTranscriptActivity(nowMs: number): { activeCount: number; latestMtimeMs: number } {
    const brainDir = path.join(this.homeDir, ".gemini", "antigravity", "brain");
    if (!fs.existsSync(brainDir)) return { activeCount: 0, latestMtimeMs: 0 };

    let activeCount = 0;
    let latestMtimeMs = 0;
    try {
      const entries = fs.readdirSync(brainDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const logFile = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
        try {
          const st = fs.statSync(logFile);
          if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
          if (nowMs - st.mtimeMs <= 25_000) activeCount += 1;
        } catch {
          // ignore missing transcript
        }
      }
    } catch {
      // ignore
    }
    return { activeCount, latestMtimeMs };
  }

  pollNow(): Promise<{ harness: HarnessSnapshot; quota: AgyQuotaSnapshot }> {
    if (this.inFlightPromise) return this.inFlightPromise;
    const p = this.runPoll().finally(() => {
      if (this.inFlightPromise === p) this.inFlightPromise = null;
    });
    this.inFlightPromise = p;
    return p;
  }

  private async runPoll(): Promise<{ harness: HarnessSnapshot; quota: AgyQuotaSnapshot }> {
    const now = Date.now();
    try {
      const { installed, endpoints } = this.listCandidateEndpoints();

      if (!installed) {
        this.failures = 0;
        this.lastQuotaSuccessAt = 0;
        this.lastHarnessSuccessAt = 0;
        this.harness = {
          ...this.harness,
          status: "not_installed",
          detail: "未安装",
          activeCount: 0,
          updatedAt: now,
          stale: false,
          error: undefined,
        };
        this.quota = {
          status: "not_installed",
          source: "agy_ls",
          updatedAt: now,
          stale: false,
          groups: [],
          defaultGroupIndex: 0,
        };
        this.emit("updated");
        this.scheduleNext(this.pollMs);
        return { harness: this.getHarnessSnapshot(), quota: this.getQuotaSnapshot() };
      }

      const activity = this.detectRecentTranscriptActivity(now);
      let rpcParsed: { groups: AgyQuotaGroup[]; defaultGroupIndex: number } | null = null;
      let lastErr = "";

      for (const ep of endpoints) {
        try {
          const raw = await this.postRpcFn(ep, "RetrieveUserQuotaSummary", {}, this.rpcTimeoutMs);
          const parsed = normalizeAgyQuotaSummary(raw);
          if (parsed) {
            this.cachedEndpoint = ep;
            rpcParsed = parsed;
            break;
          }
          lastErr = "空额度响应";
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
          if (this.cachedEndpoint && this.cachedEndpoint.port === ep.port) {
            this.cachedEndpoint = null;
          }
        }
      }

      if (rpcParsed) {
        this.failures = 0;
        this.lastQuotaSuccessAt = now;
        this.lastHarnessSuccessAt = now;
        const isActive = activity.activeCount > 0;
        this.harness = {
          ...this.harness,
          status: isActive ? "active" : "idle",
          detail: isActive ? `运行中 (${activity.activeCount})` : "在线空闲",
          activeCount: activity.activeCount,
          source: "agy_ls",
          updatedAt: now,
          lastSuccessAt: now,
          stale: false,
          error: undefined,
        };
        this.quota = {
          status: "ok",
          source: "agy_ls",
          updatedAt: now,
          stale: false,
          groups: rpcParsed.groups,
          defaultGroupIndex: rpcParsed.defaultGroupIndex,
        };
        this.emit("updated");
        this.scheduleNext(this.pollMs);
      } else {
        // Distinguish login_required (HTTP 401/403) vs offline idle vs transient failure
        const isAuthErr = /HTTP\s*(401|403)|unauth|login/i.test(lastErr);
        if (isAuthErr) {
          this.failures = 0;
          this.lastQuotaSuccessAt = 0;
          this.harness = {
            ...this.harness,
            status: "login_required",
            detail: "需要登录",
            activeCount: 0,
            updatedAt: now,
            stale: false,
            error: lastErr,
          };
          this.quota = {
            status: "login_required",
            source: "agy_ls",
            updatedAt: now,
            stale: false,
            groups: [],
            defaultGroupIndex: 0,
            error: lastErr,
          };
          this.emit("updated");
          this.scheduleNext(this.pollMs);
        } else {
          this.failures = Math.min(this.failures + 1, 5);
          const canStaleQuota =
            this.lastQuotaSuccessAt > 0 &&
            now - this.lastQuotaSuccessAt < this.cacheTtlMs &&
            this.quota.groups.length > 0;
          const canStaleHarness =
            this.lastHarnessSuccessAt > 0 && now - this.lastHarnessSuccessAt < this.cacheTtlMs;

          if (endpoints.length === 0) {
            this.harness = {
              ...this.harness,
              status: activity.activeCount > 0 ? "active" : "idle",
              detail: activity.activeCount > 0 ? "活动会话" : "未启动 LS",
              activeCount: activity.activeCount,
              source: "agy_daemon",
              updatedAt: now,
              stale: false,
              error: undefined,
            };
          } else {
            this.harness = {
              ...this.harness,
              status: canStaleHarness ? "stale" : "unavailable",
              detail: canStaleHarness ? "状态过期" : "LS 不可达",
              activeCount: 0,
              updatedAt: canStaleHarness ? this.harness.updatedAt : now,
              stale: canStaleHarness,
              error: lastErr || "无活跃 LS",
            };
          }

          if (canStaleQuota) {
            this.quota = {
              ...this.quota,
              status: "stale",
              stale: true,
              error: lastErr || "LS 无响应",
            };
          } else {
            this.quota = {
              status: "unavailable",
              source: "agy_ls",
              updatedAt: now,
              stale: false,
              groups: [],
              defaultGroupIndex: 0,
              error: lastErr || (endpoints.length === 0 ? "AGY 未运行" : "LS 请求失败"),
            };
          }
          this.emit("updated");
          const backoffMs = Math.min(60_000, 5000 * 2 ** (this.failures - 1));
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

  getQuotaSnapshot(): AgyQuotaSnapshot {
    return {
      ...this.quota,
      groups: this.quota.groups.map((g) => ({
        ...g,
        fiveHour: g.fiveHour ? { ...g.fiveHour } : null,
        weekly: g.weekly ? { ...g.weekly } : null,
      })),
    };
  }
}
