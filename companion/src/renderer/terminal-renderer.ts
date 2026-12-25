import type { Terminal } from "@xterm/headless";
import { PixelCanvas } from "./pixel-canvas.js";
import { defaultLayout, PAGE_CATALOG, type PageLayout } from "./layout.js";
import { label, mark } from "./panel-ui.js";
import { PANEL_HEIGHT, PANEL_WIDTH } from "./st7305.js";
import type { ThemeId } from "../skills/store.js";
import {
  TERMINAL_GEOMETRIES,
  type TerminalFontSize,
  type TerminalGeometry,
  type TerminalOverlayState,
  type TerminalStatusSnapshot,
} from "../terminal/types.js";
import { isCellInSelection } from "../terminal/vt-input.js";

/**
 * Crisp 11x15 monochrome arrow cursor mask:
 *  '.' = transparent, 'B' = black outline, 'W' = white fill (visible on both light and dark cells!).
 */
const POINTER_SPRITE: readonly string[] = [
  "B..........",
  "BB.........",
  "BWB........",
  "BWWB.......",
  "BWWWB......",
  "BWWWWB.....",
  "BWWWWWB....",
  "BWWWWWWB...",
  "BWWWWWWWB..",
  "BWWWWWWWWW.",
  "BWWWWWBBBB.",
  "BWWBWWB....",
  "BWB.BWWB...",
  "BB...BWWB..",
  "......BB...",
];

function drawPointerSprite(pc: PixelCanvas, px: number, py: number, invertedPanel: boolean): void {
  const x0 = Math.round(px);
  const y0 = Math.round(py);
  for (let row = 0; row < POINTER_SPRITE.length; row++) {
    const line = POINTER_SPRITE[row]!;
    for (let col = 0; col < line.length; col++) {
      const ch = line[col]!;
      if (ch === ".") continue;
      // On normal white screen: black border + white interior; on inverted black screen: white border + black interior
      const isBlack = invertedPanel ? ch === "W" : ch === "B";
      pc.setPixel(x0 + col, y0 + row, isBlack);
    }
  }
}

export interface RenderedTerminalFrame {
  fb: Uint8Array;
  png: Buffer;
  renderMs: number;
}

/**
 * Draw crisp 1-bit pixel-aligned strokes for Unicode Box Drawing characters (U+2500..U+257F)
 * so TUI tables and borders have zero anti-aliased gaps on the 400x300 ST7305 monochrome screen.
 */
function drawBoxDrawingChar(
  pc: PixelCanvas,
  ch: string,
  x: number,
  y: number,
  w: number,
  h: number,
  fgBlack: boolean,
): boolean {
  const cp = ch.codePointAt(0);
  if (cp === undefined || cp < 0x2500 || cp > 0x257f) return false;

  const mx = x + Math.floor(w / 2);
  const my = y + Math.floor(h / 2);

  const hLine = (x0: number, x1: number, yy: number, thick = 1) => {
    pc.fillRect(x0, yy, Math.max(1, x1 - x0), thick, fgBlack);
  };
  const vLine = (xx: number, y0: number, y1: number, thick = 1) => {
    pc.fillRect(xx, y0, thick, Math.max(1, y1 - y0), fgBlack);
  };

  switch (ch) {
    case "─":
    case "━":
    case "┄":
    case "┈":
      hLine(x, x + w, my, ch === "━" ? 2 : 1);
      return true;
    case "═":
      hLine(x, x + w, my - 1, 1);
      hLine(x, x + w, my + 1, 1);
      return true;
    case "│":
    case "┃":
    case "┆":
    case "┊":
      vLine(mx, y, y + h, ch === "┃" ? 2 : 1);
      return true;
    case "║":
      vLine(mx - 1, y, y + h, 1);
      vLine(mx + 1, y, y + h, 1);
      return true;
    case "┌":
    case "┏":
    case "╭":
    case "╔":
      hLine(mx, x + w, my);
      vLine(mx, my, y + h);
      return true;
    case "┐":
    case "┓":
    case "╮":
    case "╗":
      hLine(x, mx + 1, my);
      vLine(mx, my, y + h);
      return true;
    case "└":
    case "┗":
    case "╰":
    case "╚":
      hLine(mx, x + w, my);
      vLine(mx, y, my + 1);
      return true;
    case "┘":
    case "┛":
    case "╯":
    case "╝":
      hLine(x, mx + 1, my);
      vLine(mx, y, my + 1);
      return true;
    case "├":
    case "┣":
    case "╠":
      vLine(mx, y, y + h);
      hLine(mx, x + w, my);
      return true;
    case "┤":
    case "┫":
    case "╣":
      vLine(mx, y, y + h);
      hLine(x, mx + 1, my);
      return true;
    case "┬":
    case "┳":
    case "╦":
      hLine(x, x + w, my);
      vLine(mx, my, y + h);
      return true;
    case "┴":
    case "┻":
    case "╩":
      hLine(x, x + w, my);
      vLine(mx, y, my + 1);
      return true;
    case "┼":
    case "╋":
    case "╬":
      hLine(x, x + w, my);
      vLine(mx, y, y + h);
      return true;
    default:
      return false;
  }
}

/**
 * Zero-antialiasing 1-bit EBDT bitmap rasterizer for `@xterm/headless` buffers.
 * Aligns 1-bit MS Gothic (6x12 / 8x16) ASCII and 1-bit SimSun (12x12 / 16x16 / 17x17) CJK
 * directly onto fixed monospace cells with crisp pixel-perfect box-drawing and inverse video.
 */
export class TerminalCanvasRenderer {
  private readonly pc: PixelCanvas;

  constructor() {
    this.pc = new PixelCanvas(PANEL_WIDTH, PANEL_HEIGHT);
  }

  render(
    term: Terminal,
    status: TerminalStatusSnapshot,
    options: {
      fontSize: TerminalFontSize;
      inverted: boolean;
      theme: ThemeId;
      layout?: PageLayout;
      releaseHotkey?: string;
      connected: boolean;
      transportLabel?: "USB" | "WSS";
      needPng?: boolean;
      overlay?: TerminalOverlayState;
    },
  ): RenderedTerminalFrame {
    const t0 = performance.now();
    const geom: TerminalGeometry = TERMINAL_GEOMETRIES[options.fontSize];
    const pc = this.pc;
    const overlay = options.overlay;
    const captured = Boolean(overlay?.captured || status.screenCaptured);

    const bgIsWhite = !options.inverted;
    const fgIsBlack = !options.inverted;

    // Fill background
    pc.clear(bgIsWhite);

    // Header bar (22 px) - invert header contrast when in secondary-screen takeover mode!
    const baseHdrBgBlack = options.theme === "ascii" ? fgIsBlack : !fgIsBlack;
    const hdrBgBlack = captured ? !baseHdrBgBlack : baseHdrBgBlack;
    const hdrFgBlack = !hdrBgBlack;
    pc.fillRect(0, 0, PANEL_WIDTH, geom.headerH, hdrBgBlack);

    const modeBadge = status.altBuffer
      ? "ALT"
      : status.scrollOffset > 0
        ? `-${status.scrollOffset}L`
        : "LIVE";
    const { fields, title, note } = options.layout ?? defaultLayout("terminal");
    const leftTitle = [
      captured ? "控屏中" : title || PAGE_CATALOG.terminal.title,
      fields.includes("profile") && status.profile.toUpperCase(),
      fields.includes("mode") && (status.running || status.altBuffer || status.scrollOffset) ? modeBadge : "",
    ].filter(Boolean).join("  ");
    const rightTag = overlay?.toast || (captured ? (options.releaseHotkey || "Ctrl+Alt+Space") + " 释放" : note || [
      fields.includes("hints") && (status.bootPresetEnabled ? "右键预设" : "右键翻屏"),
      fields.includes("link") && (options.connected ? options.transportLabel ?? "USB" : "离线"),
    ].filter(Boolean).join("  "));
    const opts = { black: hdrFgBlack, mono: true };
    const rw = Math.min(208, pc.measureText(rightTag, 12, opts));
    pc.fillRect(6, 3, 30, 16, hdrFgBlack);
    label(pc, status.running ? ">_" : "停", 6, 16, 30, 12, { mono: true, bold: true, black: hdrBgBlack }, "center");
    label(pc, leftTitle, 44, 16, 342 - rw, 12, opts);
    label(pc, rightTag, 394 - rw, 16, rw, 12, opts, "right");

    if (options.theme === "card") {
      pc.fillRect(0, geom.headerH - 2, PANEL_WIDTH, 2, fgIsBlack);
    }

    // Center terminal grid horizontally within 400 px
    const gridW = geom.cols * geom.cellW;
    const originX = Math.max(0, Math.floor((PANEL_WIDTH - gridW) / 2));
    const originY = geom.headerH + 2;

    const buf = term.buffer.active;
    // Only the pristine stopped terminal gets an empty state. Preserve output
    // from a completed command, including buffers populated without a PTY.
    if (!status.running && !captured && status.outputSeq === 0 && !status.altBuffer &&
        !Array.from({ length: buf.length }, (_, i) => buf.getLine(i)?.translateToString(true)).some(Boolean)) {
      mark(pc, 176, 88, 3, fgIsBlack);
      label(pc, "终端未启动", 12, 169, 376, 17, { black: fgIsBlack }, "center");
      label(pc, "在控制台打开「终端」并点击启动", 12, 202, 376, 14, { black: fgIsBlack }, "center");
    }
    const maxScroll = Math.max(0, buf.baseY);
    const clampedScroll = status.altBuffer ? 0 : Math.max(0, Math.min(status.scrollOffset, maxScroll));
    const startLine = Math.max(0, buf.baseY - clampedScroll);

    // Exact 1-bit EBDT strike pairing:
    // small (6x14):  12px MS Gothic (6px ASCII) + 12px SimSun (12px CJK)
    // medium (8x17): 16px MS Gothic (8px ASCII) + 16px SimSun (16px CJK)
    // large (9x21):  16px MS Gothic (8px ASCII) + 17px SimSun (17px CJK)
    const asciiPpem = options.fontSize === "small" ? 12 : 16;
    const cjkPpem = options.fontSize === "small" ? 12 : options.fontSize === "medium" ? 16 : 17;

    const reusableCell = buf.getNullCell();
    const rowsToDraw = Math.min(geom.rows, term.rows);
    const colsToDraw = Math.min(geom.cols, term.cols);

    for (let r = 0; r < rowsToDraw; r++) {
      const line = buf.getLine(startLine + r);
      if (!line) continue;
      const cellY = originY + r * geom.cellH;

      let c = 0;
      while (c < colsToDraw) {
        const cell = line.getCell(c, reusableCell);
        if (!cell) {
          c++;
          continue;
        }
        const width = cell.getWidth();
        if (width === 0) {
          c++;
          continue;
        }

        const selectedCell = isCellInSelection(c, r, overlay?.selection);
        const inverseCell = Boolean(cell.isInverse()) !== selectedCell;
        const bold = Boolean(cell.isBold());
        const underline = Boolean(cell.isUnderline());
        const chars = cell.getChars();

        const cx = originX + c * geom.cellW;
        const cw = width * geom.cellW;
        const cellFgBlack = inverseCell ? !fgIsBlack : fgIsBlack;
        const cellBgBlack = !cellFgBlack;

        if (inverseCell) {
          pc.fillRect(cx, cellY, cw, geom.cellH, cellBgBlack);
        }

        if (chars && chars !== " ") {
          if (width === 1 && chars.length === 1 && drawBoxDrawingChar(pc, chars, cx, cellY, cw, geom.cellH, cellFgBlack)) {
            // Crisp pixel-aligned vector box drawing
          } else {
            const normalized = chars.normalize("NFC");
            const firstCh = Array.from(normalized)[0] ?? " ";
            const isWide = width === 2 || (firstCh.codePointAt(0) ?? 0) > 0x7f;
            pc.drawCellChar(normalized, cx, cellY, cw, geom.cellH, isWide ? cjkPpem : asciiPpem, {
              black: cellFgBlack,
              bold,
            });
          }
        }

        if (underline) {
          pc.fillRect(cx, cellY + geom.cellH - 1, cw, 1, cellFgBlack);
        }

        c += Math.max(1, width);
      }
    }

    // Draw cursor block when viewing live bottom row and PTY is running
    if (status.running && clampedScroll === 0) {
      const curX = buf.cursorX;
      const curY = buf.cursorY;
      if (curX >= 0 && curX < colsToDraw && curY >= 0 && curY < rowsToDraw) {
        const px = originX + curX * geom.cellW;
        const py = originY + curY * geom.cellH;
        pc.strokeRect(px, py, geom.cellW, geom.cellH, fgIsBlack, 1);
      }
    }

    // Draw crisp 1-bit mouse arrow pointer when in secondary-screen takeover mode
    if (captured && overlay?.pointer) {
      drawPointerSprite(pc, overlay.pointer.x, overlay.pointer.y, options.inverted);
    }

    const fb = pc.toSt7305();
    const png = options.needPng ? pc.toPng() : Buffer.alloc(0);
    return {
      fb,
      png,
      renderMs: Number((performance.now() - t0).toFixed(2)),
    };
  }
}
