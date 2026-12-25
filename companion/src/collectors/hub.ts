import { EventEmitter } from "node:events";
import type { MossStatusSnapshot, QuotasBundleSnapshot, SystemMetricsSnapshot } from "./types.js";
import { SystemMonitor, type SystemMonitorOptions } from "./system-nvml.js";
import { AgyCollector, type AgyCollectorOptions } from "./harnesses/agy.js";
import { CodexCollector, type CodexCollectorOptions } from "./harnesses/codex.js";
import {
  ClaudeCodeCollector,
  DshCollector,
  PiCollector,
  type DshCollectorOptions,
  type LocalHarnessBaseOptions,
} from "./harnesses/local-harnesses.js";
import {
  CursorCollector,
  OpenCodeCollector,
  WindsurfCollector,
  type ExtendedHarnessOptions,
} from "./harnesses/extended-harnesses.js";
import { DeepSeekBalanceCollector, type DeepSeekBalanceOptions } from "./balances/deepseek.js";
import {
  CustomBalanceManager,
  type CustomBalanceManagerOptions,
} from "./balances/jsonpath-balance.js";
import {
  MossMcpUsageCollector,
  type MossMcpCollectorOptions,
} from "./balances/moss-mcp.js";

export interface CollectorsHubOptions {
  system?: SystemMonitorOptions;
  agy?: AgyCollectorOptions;
  codex?: CodexCollectorOptions;
  claude?: LocalHarnessBaseOptions;
  dsh?: DshCollectorOptions;
  pi?: LocalHarnessBaseOptions;
  opencode?: ExtendedHarnessOptions;
  cursor?: ExtendedHarnessOptions;
  windsurf?: ExtendedHarnessOptions;
  deepseek?: DeepSeekBalanceOptions;
  customBalances?: CustomBalanceManagerOptions;
  mossMcp?: MossMcpCollectorOptions;
}

export class CollectorsHub extends EventEmitter {
  public readonly system: SystemMonitor;
  public readonly agy: AgyCollector;
  public readonly codex: CodexCollector;
  public readonly claude: ClaudeCodeCollector;
  public readonly dsh: DshCollector;
  public readonly pi: PiCollector;
  public readonly opencode: OpenCodeCollector;
  public readonly cursor: CursorCollector;
  public readonly windsurf: WindsurfCollector;
  public readonly deepseek: DeepSeekBalanceCollector;
  public readonly customBalances: CustomBalanceManager;
  public readonly mossMcp: MossMcpUsageCollector;

  private started = false;
  private paused = false;
  private mossStatusProvider: (() => MossStatusSnapshot) | null = null;

  constructor(options: CollectorsHubOptions = {}) {
    super();
    this.system = new SystemMonitor(options.system);
    this.agy = new AgyCollector(options.agy);
    this.codex = new CodexCollector(options.codex);
    this.claude = new ClaudeCodeCollector(options.claude);
    this.dsh = new DshCollector(options.dsh);
    this.pi = new PiCollector(options.pi);
    this.opencode = new OpenCodeCollector(options.opencode);
    this.cursor = new CursorCollector(options.cursor);
    this.windsurf = new WindsurfCollector(options.windsurf);
    this.deepseek = new DeepSeekBalanceCollector(options.deepseek);
    this.customBalances = new CustomBalanceManager(options.customBalances);
    this.mossMcp = new MossMcpUsageCollector(options.mossMcp);

    this.system.on("updated", () => this.emit("system_updated"));
    for (const c of [
      this.agy,
      this.codex,
      this.claude,
      this.dsh,
      this.pi,
      this.opencode,
      this.cursor,
      this.windsurf,
      this.deepseek,
      this.customBalances,
      this.mossMcp,
    ]) {
      c.on("updated", () => this.emit("quotas_updated"));
    }
  }

  start(): void {
    this.paused = false;
    if (this.started) return; // Idempotent: never start a second set of collectors!
    this.started = true;
    this.system.start();
    this.agy.start();
    this.codex.start();
    this.claude.start();
    this.dsh.start();
    this.pi.start();
    this.opencode.start();
    this.cursor.start();
    this.windsurf.start();
    this.deepseek.start();
    this.customBalances.start();
    this.mossMcp.start();
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.system.pause();
    this.agy.pause();
    this.codex.pause();
    this.claude.pause();
    this.dsh.pause();
    this.pi.pause();
    this.opencode.pause();
    this.cursor.pause();
    this.windsurf.pause();
    this.deepseek.pause();
    this.customBalances.pause();
    this.mossMcp.pause();
  }

  resume(): void {
    if (!this.started) {
      this.start();
      return;
    }
    if (!this.paused) return;
    this.paused = false;
    this.system.resume();
    this.agy.resume();
    this.codex.resume();
    this.claude.resume();
    this.dsh.resume();
    this.pi.resume();
    this.opencode.resume();
    this.cursor.resume();
    this.windsurf.resume();
    this.deepseek.resume();
    this.customBalances.resume();
    this.mossMcp.resume();
  }

  stop(): void {
    this.started = false;
    this.paused = true;
    this.system.stop();
    this.agy.stop();
    this.codex.stop();
    this.claude.stop();
    this.dsh.stop();
    this.pi.stop();
    this.opencode.stop();
    this.cursor.stop();
    this.windsurf.stop();
    this.deepseek.stop();
    this.customBalances.stop();
    this.mossMcp.stop();
  }

  async refreshAll(): Promise<void> {
    this.system.sampleNow();
    await Promise.allSettled([
      this.agy.pollNow(),
      this.codex.pollNow(),
      this.claude.pollNow(),
      this.dsh.pollNow(),
      this.pi.pollNow(),
      this.opencode.pollNow(),
      this.cursor.pollNow(),
      this.windsurf.pollNow(),
      this.deepseek.pollNow(),
      this.customBalances.pollAll(),
      this.mossMcp.pollNow(),
    ]);
  }

  getSystemSnapshot(): SystemMetricsSnapshot {
    return this.system.getSnapshot();
  }

  setMossStatusProvider(fn: (() => MossStatusSnapshot) | null): void {
    this.mossStatusProvider = fn;
  }

  getQuotasSnapshot(): QuotasBundleSnapshot {
    const moss: MossStatusSnapshot = this.mossStatusProvider
      ? this.mossStatusProvider()
      : {
          status: "not_configured",
          label: "未配置 MOSS Key",
          source: "moss_live_1_1",
          updatedAt: Date.now(),
          configured: false,
          billingAlert402: false,
          sessionCount: 0,
          confirmedDurationMs: 0,
          localEstimatedDurationMs: 0,
          estimatedCostCny: 0,
          pendingCount: 0,
          unconfirmedCount: 0,
          walletBalanceNote: "余额见 MOSS 账单",
        };
    return {
      harnesses: {
        agy: this.agy.getHarnessSnapshot(),
        codex: this.codex.getHarnessSnapshot(),
        claude: this.claude.getSnapshot(),
        dsh: this.dsh.getSnapshot(),
        pi: this.pi.getSnapshot(),
        opencode: this.opencode.getSnapshot(),
        cursor: this.cursor.getSnapshot(),
        windsurf: this.windsurf.getSnapshot(),
      },
      agyQuota: this.agy.getQuotaSnapshot(),
      codexQuota: this.codex.getQuotaSnapshot(),
      deepseek: this.deepseek.getSnapshot(),
      moss,
      mossMcp: this.mossMcp.getSnapshot(),
      customBalances: this.customBalances.getSnapshots(),
    };
  }

  getHealthSummary() {
    const activeTimers = {
      system: this.system.activeTimerCount(),
      agy: this.agy.activeTimerCount(),
      codex: this.codex.activeTimerCount(),
      claude: this.claude.activeTimerCount(),
      dsh: this.dsh.activeTimerCount(),
      pi: this.pi.activeTimerCount(),
      opencode: this.opencode.activeTimerCount(),
      cursor: this.cursor.activeTimerCount(),
      windsurf: this.windsurf.activeTimerCount(),
      deepseek: this.deepseek.activeTimerCount(),
      customBalances: this.customBalances.activeTimerCount(),
      mossMcp: this.mossMcp.activeTimerCount(),
    };
    const totalActiveTimers = Object.values(activeTimers).reduce((a, b) => a + b, 0);
    return {
      started: this.started,
      paused: this.paused,
      activeTimers,
      totalActiveTimers,
      managedCodexPid: this.codex.getManagedChildPid(),
    };
  }
}
