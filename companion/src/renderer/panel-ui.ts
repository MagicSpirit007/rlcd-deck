import type { ThemeId } from "../skills/store.js";
import { DECK_MARK } from "./mark.js";
import { PixelCanvas, type DrawTextOptions } from "./pixel-canvas.js";

// All dimensions are physical pixels on the landscape 400 × 300 panel.
export function mark(pc: PixelCanvas, x: number, y: number, scale = 1, ink = true): void {
  DECK_MARK.forEach((line, row) => {
    for (let col = 0; col < line.length; col++) {
      const pixel = line[col];
      if (pixel !== ".") pc.fillRect(x + col * scale, y + row * scale, scale, scale, pixel === "#" ? ink : !ink);
    }
  });
}

export function label(
  pc: PixelCanvas, text: string, x: number, baseline: number, width: number, size = 14,
  opts: DrawTextOptions = {}, align: "left" | "center" | "right" = "left",
): boolean {
  const fit = pc.fitText(text, width, size, opts);
  const dx = align === "right" ? width - fit.width : align === "center" ? Math.floor((width - fit.width) / 2) : 0;
  pc.drawText(fit.text, x + Math.max(0, dx), baseline, size, { ...opts, clipRight: x + width });
  return fit.truncated;
}

export function panelHeader(pc: PixelCanvas, theme: ThemeId, title: string, meta: string): void {
  const dark = theme === "ascii";
  if (dark) pc.fillRect(0, 0, 400, 34);
  else pc.drawHLine(12, 33, 376, true, 2);
  mark(pc, 12, 9);
  const rw = Math.min(200, pc.measureText(meta, 13, { mono: true }));
  label(pc, title, 38, 23, 340 - rw, 17, { black: !dark, bold: true });
  label(pc, meta, 388 - rw, 22, rw, 13, { black: !dark, mono: true }, "right");
}

export function panelFooter(pc: PixelCanvas, page: number, text: string, meta: string): void {
  pc.drawHLine(12, 271, 376);
  for (let i = 0; i < 4; i++) {
    const x = 12 + i * 11;
    if (page === i + 1) pc.fillRect(x, 282, 8, 7);
    else pc.strokeRect(x, 282, 8, 7);
  }
  const metaW = Math.min(pc.measureText(meta, 12), 160);
  label(pc, text, 65, 290, 317 - metaW, 12);
  label(pc, meta, 388 - metaW, 290, metaW, 12, {}, "right");
}

export function meter(pc: PixelCanvas, x: number, y: number, w: number, value: number | null, theme: ThemeId): void {
  const available = value !== null && Number.isFinite(value);
  const filled = Math.round(w * Math.max(0, Math.min(100, value ?? 0)) / 100);
  if (theme === "card") {
    pc.strokeRect(x, y, w, 9);
    if (available) pc.fillRect(x + 2, y + 2, Math.max(0, Math.round(filled * (w - 4) / w)), 5);
  } else if (available) {
    for (let dx = 0; dx < w - 2; dx += 5) {
      pc.fillRect(x + dx, y + (dx < filled ? 0 : 6), 3, dx < filled ? 9 : 3);
    }
  }
  if (!available) {
    for (let dx = 2; dx < w - 5; dx += 6) pc.drawLine(x + dx, y + 6, x + dx + 3, y + 2);
  }
}

// Hand-drawn 5 × 7 numerals scale by whole pixels. In particular, the three
// digits of "100" fit beside the unit in a quarter of the display.
const digits: Record<string, number[]> = {
  "0": [14, 17, 17, 17, 17, 17, 14], "1": [4, 12, 4, 4, 4, 4, 14],
  "2": [14, 17, 1, 2, 4, 8, 31], "3": [30, 1, 1, 14, 1, 1, 30],
  "4": [2, 6, 10, 18, 31, 2, 2], "5": [31, 16, 16, 30, 1, 1, 30],
  "6": [14, 16, 16, 30, 17, 17, 14], "7": [31, 1, 2, 4, 8, 8, 8],
  "8": [14, 17, 17, 14, 17, 17, 14], "9": [14, 17, 17, 15, 1, 1, 14],
  "-": [0, 0, 0, 14, 0, 0, 0], ":": [0, 4, 4, 0, 4, 4, 0],
};

function pixelDigits(pc: PixelCanvas, str: string, x: number, y: number, scale: number): void {
  for (const char of str) {
    digits[char]!.forEach((bits, row) => {
      for (let col = 0; col < 5; col++) {
        if (bits & (16 >> col)) pc.fillRect(x + col * scale, y + row * scale, scale, scale);
      }
    });
    x += 6 * scale;
  }
}

export function meterNumber(pc: PixelCanvas, x: number, y: number, value: number | null, scale: number): void {
  const str = value == null || !Number.isFinite(value) ? "--" : String(Math.round(Math.max(0, Math.min(value, 100))));
  pixelDigits(pc, str, x, y, scale);
  if (str !== "--") pc.drawText("%", x + str.length * 6 * scale + 1, y + 7 * scale - 1, 16, { bold: true });
}

export function panelClock(pc: PixelCanvas, mid: number, hhmm: string | null, caption: string): void {
  // Five 5×7 glyphs with four gaps at 12× scale occupy 348×84 pixels.
  pixelDigits(pc, hhmm || "--:--", 26, mid - 57, 12);
  label(pc, caption, 12, mid + 56, 376, 16, { mono: true }, "center");
}
