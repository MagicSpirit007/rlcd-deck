import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import type { GpuMetrics, SystemMetricsSnapshot } from "./types.js";
import {
  readNetworkTotals,
  readWindowsMemory,
  sharedNvmlSession,
  type NvmlSample,
  type WinNetTotals,
} from "./win32-native.js";

export interface SystemMonitorOptions {
  intervalMs?: number;
  diskDrive?: string;
  historyLength?: number;
  sampleGpu?: () => { ok: true; data: NvmlSample } | { ok: false; error: string };
  sampleNet?: () => WinNetTotals | null;
}

interface CpuTickTotals {
  idle: number;
  total: number;
}

function readCpuTicks(): CpuTickTotals {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
}

export class SystemMonitor extends EventEmitter {
  private readonly intervalMs: number;
  private readonly diskDrive: string;
  private readonly historyLength: number;
  private readonly sampleGpuFn: () => { ok: true; data: NvmlSample } | { ok: false; error: string };
  private readonly sampleNetFn: () => WinNetTotals | null;

  private timer: NodeJS.Timeout | null = null;
  private paused = false;
  private simulateNoNvidia = false;

  private prevCpu: CpuTickTotals | null = null;
  private prevNet: { inOctets: bigint; outOctets: bigint; atMs: number } | null = null;
  private snapshot: SystemMetricsSnapshot;

  constructor(options: SystemMonitorOptions = {}) {
    super();
    this.intervalMs = Math.max(500, options.intervalMs ?? 1000);
    this.diskDrive = options.diskDrive ?? (process.platform === "win32" ? "C:\\" : "/");
    this.historyLength = Math.max(8, options.historyLength ?? 24);
    this.sampleGpuFn = options.sampleGpu ?? (() => sharedNvmlSession.sample());
    this.sampleNetFn = options.sampleNet ?? (() => readNetworkTotals());

    this.snapshot = {
      updatedAt: 0,
      cpuPercent: 0,
      ramPercent: 0,
      ramUsedGb: 0,
      ramTotalGb: 0,
      diskDrive: this.diskDrive.replace(/\\+$/, ""),
      diskPercent: 0,
      diskFreeGb: 0,
      diskTotalGb: 0,
      gpu: {
        status: "unavailable",
        name: "GPU",
        utilPercent: null,
        memPercent: null,
        tempC: null,
        source: "nvml",
      },
      netRxBytesPerSec: 0,
      netTxBytesPerSec: 0,
      netRxHistory: [],
      netTxHistory: [],
    };
  }

  start(): void {
    this.paused = false;
    if (this.timer) return; // Idempotent: never create duplicate timers!
    this.prevCpu = readCpuTicks();
    const initNet = this.sampleNetFn();
    if (initNet) {
      this.prevNet = { inOctets: initNet.inOctets, outOctets: initNet.outOctets, atMs: Date.now() };
    }
    this.sampleNow();
    this.timer = setInterval(() => {
      if (!this.paused) {
        this.sampleNow();
      }
    }, this.intervalMs);
    this.timer.unref?.();
  }

  pause(): void {
    this.paused = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  resume(): void {
    if (!this.paused && this.timer) return;
    this.paused = false;
    this.start();
  }

  stop(): void {
    this.pause();
    sharedNvmlSession.shutdown();
  }

  isRunning(): boolean {
    return this.timer !== null && !this.paused;
  }

  activeTimerCount(): number {
    return this.timer ? 1 : 0;
  }

  setSimulateNoNvidia(disabled: boolean): void {
    this.simulateNoNvidia = disabled;
    this.sampleNow();
  }

  getSnapshot(): SystemMetricsSnapshot {
    return {
      ...this.snapshot,
      gpu: { ...this.snapshot.gpu },
      netRxHistory: [...this.snapshot.netRxHistory],
      netTxHistory: [...this.snapshot.netTxHistory],
    };
  }

  sampleNow(): SystemMetricsSnapshot {
    const now = Date.now();

    // 1. CPU % (pure Node/libuv os.cpus delta, ZERO subprocesses)
    const curCpu = readCpuTicks();
    let cpuPercent = this.snapshot.cpuPercent;
    if (this.prevCpu) {
      const dTotal = curCpu.total - this.prevCpu.total;
      const dIdle = curCpu.idle - this.prevCpu.idle;
      if (dTotal > 0) {
        cpuPercent = Number(Math.max(0, Math.min(100, ((dTotal - dIdle) / dTotal) * 100)).toFixed(1));
      }
    }
    this.prevCpu = curCpu;

    // 2. RAM (Win32 GlobalMemoryStatusEx via koffi, ZERO subprocesses)
    const mem = readWindowsMemory();
    const ramTotalGb = Number((mem.totalBytes / (1024 ** 3)).toFixed(1));
    const ramUsedGb = Number(((mem.totalBytes - mem.availBytes) / (1024 ** 3)).toFixed(1));
    const ramPercent = Number(Math.max(0, Math.min(100, mem.loadPercent)).toFixed(1));

    // 3. Disk (Node 22 built-in fs.statfsSync, ZERO subprocesses)
    let diskPercent = this.snapshot.diskPercent;
    let diskFreeGb = this.snapshot.diskFreeGb;
    let diskTotalGb = this.snapshot.diskTotalGb;
    try {
      const st = fs.statfsSync(this.diskDrive);
      const totalBytes = st.blocks * st.bsize;
      const freeBytes = st.bavail * st.bsize;
      if (totalBytes > 0) {
        diskTotalGb = Number((totalBytes / (1024 ** 3)).toFixed(1));
        diskFreeGb = Number((freeBytes / (1024 ** 3)).toFixed(1));
        diskPercent = Number((((totalBytes - freeBytes) / totalBytes) * 100).toFixed(1));
      }
    } catch {
      // Keep last known values
    }

    // 4. GPU (In-process nvml.dll via koffi — NEVER spawns nvidia-smi.exe!)
    let gpu: GpuMetrics;
    if (this.simulateNoNvidia) {
      gpu = {
        status: "unavailable",
        name: "NVIDIA GPU",
        utilPercent: null,
        memPercent: null,
        tempC: null,
        source: "nvml",
        error: "NVIDIA 驱动不可用 (模拟)",
      };
    } else {
      const gRes = this.sampleGpuFn();
      if (gRes.ok) {
        gpu = {
          status: "ok",
          name: gRes.data.name,
          utilPercent: gRes.data.utilPercent,
          memPercent: gRes.data.memPercent,
          tempC: gRes.data.tempC,
          source: "nvml",
        };
      } else {
        gpu = {
          status: "unavailable",
          name: "GPU",
          utilPercent: null,
          memPercent: null,
          tempC: null,
          source: "nvml",
          error: gRes.error,
        };
      }
    }

    // 5. Network Rx/Tx speed (Win32 iphlpapi.dll GetIfTable2 via koffi, ZERO subprocesses)
    let netRxBytesPerSec = 0;
    let netTxBytesPerSec = 0;
    const netNow = this.sampleNetFn();
    if (netNow) {
      if (this.prevNet && now > this.prevNet.atMs) {
        const dtSec = (now - this.prevNet.atMs) / 1000;
        const dIn = netNow.inOctets >= this.prevNet.inOctets ? Number(netNow.inOctets - this.prevNet.inOctets) : 0;
        const dOut = netNow.outOctets >= this.prevNet.outOctets ? Number(netNow.outOctets - this.prevNet.outOctets) : 0;
        netRxBytesPerSec = Math.max(0, Math.round(dIn / dtSec));
        netTxBytesPerSec = Math.max(0, Math.round(dOut / dtSec));
      }
      this.prevNet = { inOctets: netNow.inOctets, outOctets: netNow.outOctets, atMs: now };
    }

    const netRxHistory = [...this.snapshot.netRxHistory, netRxBytesPerSec].slice(-this.historyLength);
    const netTxHistory = [...this.snapshot.netTxHistory, netTxBytesPerSec].slice(-this.historyLength);

    this.snapshot = {
      updatedAt: now,
      cpuPercent,
      ramPercent,
      ramUsedGb,
      ramTotalGb,
      diskDrive: this.diskDrive.replace(/\\+$/, ""),
      diskPercent,
      diskFreeGb,
      diskTotalGb,
      gpu,
      netRxBytesPerSec,
      netTxBytesPerSec,
      netRxHistory,
      netTxHistory,
    };

    this.emit("updated", this.getSnapshot());
    return this.getSnapshot();
  }
}
