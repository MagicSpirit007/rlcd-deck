import { PixelCanvas } from "./pixel-canvas.js";
import { defaultLayout, PAGE_CATALOG, type PageLayout } from "./layout.js";
import { label, meter, meterNumber, panelClock, panelFooter, panelHeader } from "./panel-ui.js";
import type { ThemeId } from "../skills/store.js";
import {
  type BoardTelemetrySnapshot,
  type HarnessId,
  type QuotaDataStatus,
  type QuotasBundleSnapshot,
  type SystemMetricsSnapshot,
} from "../collectors/types.js";

export interface RenderedBoardPage {
  fb: Uint8Array;
  png: Buffer;
  theme: ThemeId;
  page: "quotas" | "performance";
}

function formatClock(epochMs: number): string {
  if (!epochMs) return "--:--";
  const d = new Date(epochMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatRate(bytesPerSec: number): string {
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)}M/s`;
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(0)}K/s`;
  return `${Math.round(bytesPerSec)}B/s`;
}

function formatDurationBrief(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m${String(s).padStart(2, "0")}s` : `${s}s`;
}

function formatResetShort(resetsAtMs: number | null | undefined): string {
  if (!resetsAtMs) return "";
  const diffMin = Math.max(0, Math.round((resetsAtMs - Date.now()) / 60_000));
  if (diffMin >= 24 * 60) {
    return `${Math.floor(diffMin / (24 * 60))}d${Math.floor((diffMin % (24 * 60)) / 60)}h`;
  }
  if (diffMin >= 60) return `${Math.floor(diffMin / 60)}h${diffMin % 60}m`;
  return `${diffMin}m`;
}

const quotaStatus: Record<QuotaDataStatus, string> = {
  ok: "可用", stale: "过期", not_configured: "未配置", login_required: "请登录",
  not_installed: "未安装", not_integrated: "未接入", unavailable: "暂不可用",
};

const tools: HarnessId[] = ["agy", "codex", "claude", "dsh", "pi", "opencode", "cursor", "windsurf"];
const toolStatus = {
  active: "活跃", idle: "空闲", login_required: "登录", not_installed: "未装", stale: "过期", unavailable: "未知",
};

function toolGrid(pc: PixelCanvas, q: QuotasBundleSnapshot, mid: number): void {
  tools.forEach((id, i) => {
    const h = q.harnesses[id];
    const x = 12 + (i % 4) * 95;
    const y = mid + (i < 4 ? -23 : 1);
    const on = h?.status === "active";
    if (on) pc.fillRect(x, y, 91, 22);
    else pc.strokeRect(x, y, 91, 22);
    label(pc, h?.shortLabel ?? id, x + 6, y + 16, 49, 14, { black: !on, bold: true });
    label(pc, h ? toolStatus[h.status] : "--", x + 56, y + 15, 29, 12, { black: !on }, "right");
  });
}

function mossLine(q: QuotasBundleSnapshot): string {
  const m = q.moss;
  if (m.billingAlert402 || m.status === "billing_402") return "402 计费告警 · 请在控制台核对";
  if (m.configured === false && !q.mossMcp?.authorized) return "未配置";
  const duration = m.confirmedDurationMs ? formatDurationBrief(m.confirmedDurationMs)
    : m.localEstimatedDurationMs ? "~" + formatDurationBrief(m.localEstimatedDurationMs) : "";
  const cost = m.confirmedDurationMs && m.estimatedCostCny != null ? "估算 ¥" + m.estimatedCostCny.toFixed(2) : "";
  const status = {
    not_configured: "未配置", ready: "就绪", active: "通话中", pending: "待确认",
    unconfirmed: "未确认", not_integrated: "未接入",
  }[m.status];
  const mcp = q.mossMcp?.status === "ok" ? q.mossMcp.summaryText : "";
  return [status, duration, cost, mcp || m.walletBalanceNote].filter(Boolean).join("  ");
}

// Distribute spare height across visible rows. Each renderer reserves a minimum
// for its actual content, so hiding or reordering never leaves an empty slot.
interface Row {
  height: number;
  draw: (mid: number, height: number) => void;
}

function rows(pc: PixelCanvas, items: Row[], start = 38, end = 268): void {
  if (!items.length) return;
  const free = end - start - items.reduce((sum, row) => sum + row.height, 0);
  let y = start;
  items.forEach((row, i) => {
    const h = row.height + Math.round(free * (i + 1) / items.length) - Math.round(free * i / items.length);
    if (i) pc.drawHLine(12, y, 376);
    row.draw(y + Math.floor(h / 2), h);
    y += h;
  });
}

export function renderQuotasPage(
  q: QuotasBundleSnapshot, theme: ThemeId, connected: boolean, transportLabel = "USB",
  layout: PageLayout = defaultLayout("quotas"),
): RenderedBoardPage {
  const pc = new PixelCanvas();
  pc.clear(true);
  const a = q.agyQuota;
  const c = q.codexQuota;
  const primary = a.groups[a.defaultGroupIndex] ?? a.groups[0];
  const secondary = a.groups.find((g) => g !== primary);
  const ds = q.deepseek;
  const balances = (q.customBalances ?? []).filter((b) => b.configured || b.status === "ok");
  const updated: Record<string, number> = {
    agy: a.updatedAt, codex: c.updatedAt, deepseek: ds.updatedAt,
    moss: Math.max(q.moss.updatedAt, q.mossMcp?.updatedAt ?? 0),
    agents: Math.max(...tools.map((id) => q.harnesses[id]?.updatedAt ?? 0)),
    custom: Math.max(0, ...balances.map((b) => b.updatedAt ?? 0)),
  };
  const latest = Math.max(0, ...layout.fields.map((id) => updated[id] ?? 0));
  const showQuota = layout.fields.includes("codex") || layout.fields.includes("agy");
  panelHeader(pc, theme, layout.title || PAGE_CATALOG.quotas.title,
    (showQuota ? "剩余额度   " : "最近更新   ") + formatClock(latest));

  function pair(y: number, name: string, five: number | null, week: number | null) {
    label(pc, name, 12, y + 5, 112, 14, { bold: true });
    for (const [x, tag, value] of [[130, "5h", five], [264, "7d", week]] as const) {
      pc.drawText(tag, x, y + 5, 12, { mono: true });
      meter(pc, x + 19, y - 4, 65, value, theme);
      label(pc, value == null ? "--" : Math.round(value) + "%", x + 86, y + 6, 38, 16, { bold: true }, "right");
    }
  }
  function stat(y: number, name: string, text: string) {
    label(pc, name, 12, y + 5, 95, 15, { bold: true });
    label(pc, text, 110, y + 5, 278, 14, {}, "right");
  }
  const visible: Row[] = [];
  for (const field of layout.fields) {
    switch (field) {
      case "agents":
        visible.push({ height: 56, draw: (y) => toolGrid(pc, q, y) });
        break;
      case "codex":
        visible.push({ height: 31, draw(y) {
          if (c.status !== "ok" && c.status !== "stale") return stat(y, "Codex", quotaStatus[c.status]);
          const reset = formatResetShort(c.shortResetsAtMs);
          pair(y, c.stale || c.status === "stale" ? "Codex 旧 " + formatClock(c.updatedAt).slice(0, 5) : "Codex" + (reset ? "  " + reset : ""),
            c.shortRemainingPercent, c.weekRemainingPercent);
        } });
        break;
      case "agy":
        visible.push({ height: secondary ? 54 : 31, draw(y) {
          if (!primary) return stat(y, "AGY", quotaStatus[a.status]);
          const tag = a.stale || a.status === "stale" ? "AGY 旧" + formatClock(a.updatedAt).slice(0, 5) + " " : "AGY ";
          pair(y - (secondary ? 12 : 0), tag + primary.shortName,
            primary.fiveHour?.remainingPercent ?? null, primary.weekly?.remainingPercent ?? null);
          if (secondary) pair(y + 12, tag + secondary.shortName,
            secondary.fiveHour?.remainingPercent ?? null, secondary.weekly?.remainingPercent ?? null);
        } });
        break;
      case "deepseek": {
        const amount = ds.balances.map((b) => b.currency + " " + b.totalBalance).join("  ");
        const text = ds.status === "ok" || ds.status === "stale"
          ? (ds.stale || ds.status === "stale" ? "过期 " + formatClock(ds.updatedAt).slice(0, 5) + "  " : "") +
            (amount || (ds.isAvailable === false ? "无可用余额" : "暂无余额项"))
          : quotaStatus[ds.status];
        visible.push({ height: 27, draw: (y) => stat(y, "DeepSeek", text) });
        break;
      }
      case "moss":
        visible.push({ height: 27, draw: (y) => stat(y, "MOSS", mossLine(q)) });
        break;
      case "custom": {
        const text = balances.slice(0, 2).map((b) =>
          b.name + " " + (b.stale || b.status === "stale" ? "旧" + formatClock(b.updatedAt).slice(0, 5) + " " :
            b.status !== "ok" ? quotaStatus[b.status] + " " : "") +
          (b.value !== null ? b.currency + b.value : "--")).join("   ");
        visible.push({ height: 27, draw: (y) => stat(y, "自定义余额", text || "未配置") });
        break;
      }
    }
  }
  rows(pc, visible);
  const alert = q.moss.billingAlert402 || q.moss.status === "billing_402";
  panelFooter(pc, 2, alert ? "MOSS 402 计费告警" : layout.note || "左键切页   右键刷新", connected ? transportLabel : "离线");
  return { fb: pc.toSt7305(), png: pc.toPng(), theme, page: "quotas" };
}

interface Metric {
  key: string;
  percent: number | null;
  detail: string;
}

function metricStrip(pc: PixelCanvas, metrics: Metric[], theme: ThemeId, mid: number, h: number) {
  const w = Math.floor(384 / metrics.length);
  const scale = Math.min(metrics.length > 2 ? 4 : metrics.length === 2 ? 8 : 14,
    Math.max(3, Math.floor((h - 64) / 7)));
  const top = mid - Math.floor((scale * 7 + 52) / 2);
  metrics.forEach((m, i) => {
    const x = 12 + i * w;
    if (theme === "ascii") {
      pc.fillRect(x, top, 44, 17);
      label(pc, m.key, x, top + 13, 44, 14, { bold: true, black: false }, "center");
    } else label(pc, m.key, x, top + 14, w - 12, 15, { bold: true, mono: true });
    meterNumber(pc, x, top + 23, m.percent, scale);
    const barY = top + 30 + scale * 7;
    meter(pc, x, barY, w - 12, m.percent, theme);
    label(pc, m.detail, x, barY + 25, w - 10, 12);
  });
}

function network(pc: PixelCanvas, sys: SystemMetricsSnapshot, y: number, h: number) {
  const rx = sys.netRxHistory;
  const tx = sys.netTxHistory;
  const count = Math.min(52, Math.max(rx.length, tx.length));
  // RX bars above the axis, TX below it, sharing one scale.
  const peak = Math.max(1024, ...rx.slice(-52), ...tx.slice(-52));
  const height = Math.min(48, Math.floor(h / 2) - 7);
  pc.drawHLine(132, y, 256);
  for (let i = 0; i < count; i++) {
    const x = 385 - i * 5;
    const up = Math.round((rx.at(-1 - i) ?? 0) / peak * height);
    const down = Math.round((tx.at(-1 - i) ?? 0) / peak * height);
    if (up > 0) pc.fillRect(x, y - up - 1, 3, up);
    if (down > 0) pc.fillRect(x, y + 2, 3, down);
  }
  for (const [name, rate, dy] of [["下载", sys.netRxBytesPerSec, -6], ["上传", sys.netTxBytesPerSec, 16]] as const) {
    pc.drawText(name, 12, y + dy, 14);
    label(pc, sys.updatedAt ? formatRate(rate) : "--", 47, y + dy, 76, 14, { mono: true }, "right");
  }
}

export function renderPerformancePage(
  sys: SystemMetricsSnapshot, board: BoardTelemetrySnapshot | null, theme: ThemeId, connected: boolean,
  transportLabel: "USB" | "WSS" = "USB", layout: PageLayout = defaultLayout("performance"),
): RenderedBoardPage {
  const pc = new PixelCanvas();
  pc.clear(true);
  const show = (id: string) => layout.fields.includes(id);
  const boardOnly = layout.fields.every((field) => ["climate", "clock"].includes(field));
  panelHeader(pc, theme, layout.title || (boardOnly ? "板载仪表" : PAGE_CATALOG.performance.title),
    boardOnly ? "RLCD DECK" : "PC   " + formatClock(sys.updatedAt));
  const gpu = sys.gpu;
  const values: Record<string, Metric> = {
    cpu: { key: "CPU", percent: sys.cpuPercent, detail: "负载 " + sys.cpuPercent.toFixed(1) + "%" },
    ram: { key: "RAM", percent: sys.ramPercent, detail: `${sys.ramUsedGb}/${sys.ramTotalGb} G` },
    gpu: { key: "GPU", percent: gpu.status === "ok" ? gpu.utilPercent : null,
      detail: gpu.status === "ok" ? `${gpu.tempC ?? "--"}°C  显存${gpu.memPercent ?? "--"}%` : "不可用" },
    disk: { key: "DISK", percent: sys.diskPercent, detail: `${sys.diskDrive} 余${sys.diskFreeGb}G` },
  };
  const metrics = layout.fields.filter((key) => Object.hasOwn(values, key)).map((key) => {
    const v = values[key]!;
    return sys.updatedAt ? v : { key: v.key, percent: null, detail: "等待采样" };
  });
  const items: Row[] = [];
  if (boardOnly && show("clock")) {
    const rtc = board?.rtcValid && board.rtcTime ? /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(board.rtcTime) : null;
    items.push({ height: 136, draw(y) {
      panelClock(pc, y, rtc?.[2] ?? null, rtc?.[1] ?? (board ? "未校时" : "等待设备"));
    } });
  }
  if (metrics.length) items.push({ height: 90, draw: (y, h) => metricStrip(pc, metrics, theme, y, h) });
  if (show("network")) items.push({ height: 54, draw: (y, h) => network(pc, sys, y, h) });
  function stat(title: string, value: string) {
    items.push({ height: 28, draw(y, height) {
      const size = height >= 40 ? 16 : 14;
      label(pc, title, 12, y + 5, 100, size);
      label(pc, value, 116, y + 5, 272, size, { mono: true }, "right");
    } });
  }
  if (show("climate")) {
    const off = board?.shtc3OffsetC ?? 0;
    const offset = Math.abs(off) >= 0.05 ? `  (补偿 ${off > 0 ? "+" : ""}${off.toFixed(1)})` : "";
    stat("温度 / 湿度", board?.shtc3Valid && board.tempC !== null
      ? `${board.tempC.toFixed(1)}°C   ${board.humidityPct?.toFixed(0) ?? "--"}% RH${offset}`
      : board ? "传感器未响应" : "等待设备");
  }
  if (!boardOnly && show("clock")) stat("板载时钟", board?.rtcValid && board.rtcTime
    ? board.rtcTime.replace("T", " ") : board ? "未校时" : "等待设备");
  rows(pc, items);
  panelFooter(pc, 3, layout.note || "左键切页   右键刷新", connected ? transportLabel : "离线");
  return { fb: pc.toSt7305(), png: pc.toPng(), theme, page: "performance" };
}
