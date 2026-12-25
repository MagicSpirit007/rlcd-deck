import { label, mark, panelFooter, panelHeader } from "./panel-ui.js";
import { PAGE_CATALOG } from "./layout.js";
import { PixelCanvas } from "./pixel-canvas.js";
import { PANEL_HEIGHT, PANEL_WIDTH } from "./st7305.js";
import { ITEMS_PER_PAGE, type CompanionState, type SkillGroup, type ThemeId } from "../skills/store.js";

function hasNonAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

export { ITEMS_PER_PAGE };

export interface DeviceStatusOverlay {
  connected: boolean;
  transportLabel?: "USB" | "WSS";
  tempText?: string;   // e.g. "25.8°C"
  syncPending?: boolean;
  clockText?: string;
}

export interface RenderedSkillPage {
  fb: Uint8Array;
  png: Buffer;
  theme: ThemeId;
  groupIndex: number;
  groupCount: number;
  groupName: string;
  pageIndex: number;
  pageCount: number;
  truncatedIds: string[];
  missingOfflineChars: string[];
}

export function findMissingOfflineChars(
  text: string,
  supportedSet: ReadonlySet<string> | null,
): string[] {
  if (!supportedSet) return [];
  const missing = new Set<string>();
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x7f || /\s/.test(ch)) continue;
    if (!supportedSet.has(ch)) {
      missing.add(ch);
    }
  }
  return Array.from(missing);
}

function resolveGroupAndPage(
  groups: SkillGroup[],
  requestedGroup: number,
  requestedPage: number,
): { groupIndex: number; pageIndex: number; pageCount: number; group: SkillGroup | null } {
  if (groups.length === 0) {
    return { groupIndex: 0, pageIndex: 0, pageCount: 1, group: null };
  }
  const groupIndex = Math.max(0, Math.min(requestedGroup, groups.length - 1));
  const group = groups[groupIndex]!;
  const pageCount = Math.max(1, Math.ceil(group.items.length / ITEMS_PER_PAGE));
  const pageIndex = Math.max(0, Math.min(requestedPage, pageCount - 1));
  return { groupIndex, pageIndex, pageCount, group };
}

export function renderSkillPage(
  state: CompanionState,
  status: DeviceStatusOverlay,
  offlineGlyphSet: ReadonlySet<string> | null = null,
): RenderedSkillPage {
  const pc = new PixelCanvas(PANEL_WIDTH, PANEL_HEIGHT);
  pc.clear(true);

  const { groupIndex, pageIndex, pageCount, group } = resolveGroupAndPage(
    state.groups,
    state.activeGroupIndex,
    state.activePageIndex,
  );

  const truncatedIds: string[] = [];
  const missingSet = new Set<string>();
  const collectMissing = (s: string) => {
    for (const ch of findMissingOfflineChars(s, offlineGlyphSet)) {
      missingSet.add(ch);
    }
  };

  const { title, fields, note } = state.layouts.skills;
  const showTrigger = fields.includes("command");
  const showSummary = fields.includes("summary");
  const showIndex = fields.includes("index");
  const dark = state.theme === "ascii";
  const count = state.groups.length;
  const counter = group ? `${groupIndex + 1}/${count} 组   ${pageIndex + 1}/${pageCount} 页` : "";
  const heading = title || group?.name || PAGE_CATALOG.skills.title;
  panelHeader(pc, state.theme, heading, counter);

  const pageItems = group?.items.slice(pageIndex * ITEMS_PER_PAGE, (pageIndex + 1) * ITEMS_PER_PAGE) ?? [];
  if (group) collectMissing(group.name);
  if (pageItems.length === 0) {
    mark(pc, 176, 76, 3);
    label(pc, "这组还没有技能", 12, 157, 376, 17, {}, "center");
    label(pc, "在控制台的「技能清单」添加条目并保存到电脑", 12, 193, 376, 14, {}, "center");
    label(pc, "同步到设备后，断开 USB 也能查阅", 12, 219, 376, 14, {}, "center");
  } else {
    const startX = showIndex ? 44 : 12;
    const longest = Math.max(...pageItems.map(({ trigger }) =>
      pc.measureText(trigger || "(空)", 16, { bold: true, mono: !hasNonAscii(trigger) })));
    // Allow a 22-character CLI command while keeping room for two lines of help.
    const leftW = showTrigger && showSummary ? Math.min(180, Math.max(70, longest + 3)) : 388 - startX;
    const descX = showTrigger ? startX + leftW + 12 : startX;
    const step = Math.min(48, Math.floor(230 / pageItems.length));
    const offsetY = 38 + Math.floor((230 - step * pageItems.length) / 2);
    pageItems.forEach((item, i) => {
      collectMissing(item.trigger);
      collectMissing(item.summary);
      const y = offsetY + i * step + Math.floor(step / 2);
      const n = pageIndex * ITEMS_PER_PAGE + i + 1;
      if (showIndex) {
        const index = String(n).padStart(2, "0");
        if (dark) label(pc, index, 12, y + 5, 26, 13, { mono: true });
        else {
          pc.fillRect(12, y - 11, 24, 22);
          label(pc, index, 12, y + 5, 24, 12, { mono: true, black: false }, "center");
        }
      }
      let clipped = false;
      if (showTrigger) {
        const trigger = item.trigger || "(空)";
        clipped = label(pc, trigger, startX, y + 6, leftW, 16, { bold: true, mono: !hasNonAscii(trigger) });
      }
      if (showSummary) {
        const text = item.summary || "—";
        const width = 388 - descX;
        if (pc.measureText(text, 15) <= width) {
          label(pc, text, descX, y + 6, width, 15);
        } else {
          // Fit two 14 px baselines within even the six-row layout.
          const first = pc.fitText(text, width, 14);
          const line = first.truncated ? first.text.slice(0, -1) : text;
          label(pc, line, descX, y + (first.truncated ? -3 : 5), width, 14);
          if (first.truncated && label(pc, text.slice(line.length), descX, y + 13, width, 14)) clipped = true;
        }
      }
      if (clipped) truncatedIds.push(item.id);
      if (i < pageItems.length - 1 && dark) {
        for (let x = 12; x < 388; x += 4) pc.drawHLine(x, y + Math.floor(step / 2), 2);
      }
    });
  }
  const link = status.connected ? (status.transportLabel || "USB") : "离线";
  const details = fields.includes("telemetry") ? [status.tempText] : [];
  const meta = [link + (status.syncPending ? "*" : ""), ...details].filter(Boolean).join("  ");
  const hint = fields.includes("hints") ? "左键切页   右键翻页   双击右键切组" : "";
  panelFooter(pc, 1, note || hint, meta);

  return {
    fb: pc.toSt7305(),
    png: pc.toPng(),
    theme: state.theme,
    groupIndex,
    groupCount: state.groups.length,
    groupName: group?.name ?? "",
    pageIndex,
    pageCount,
    truncatedIds,
    missingOfflineChars: Array.from(missingSet),
  };
}
