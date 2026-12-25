import fs from "node:fs";
import path from "node:path";
import { createCanvas, type SKRSContext2D } from "@napi-rs/canvas";
import { monoToSt7305, PANEL_HEIGHT, PANEL_WIDTH } from "./st7305.js";

export interface DrawTextOptions {
  /** Ink color: true = black ink on white, false = white ink on black (default true). */
  black?: boolean;
  /** Prefer fixed-width monospace ASCII/Latin bitmaps (MS Gothic) over proportional (Calibri). */
  mono?: boolean;
  /** Use native 1-bit bold Latin bitmaps (Calibri Bold) or subtle mono bold. Never blurs CJK. */
  bold?: boolean;
  /** Optional hard right clip boundary in pixels. */
  clipRight?: number;
}

interface GlyphBitmap {
  w: number;
  h: number;
  bx: number;
  by: number;
  adv: number;
  /** Packed 1-bit bitmap data (1 = ink), either row byte-aligned or bit-aligned. */
  buf: Uint8Array | null;
  dataOff: number;
  bitAligned: boolean;
}

interface CmapSeg {
  start: number;
  end: number;
  delta: number;
  rangeOffset: number;
  rangePos: number;
}

interface EblcSubtable {
  firstGid: number;
  lastGid: number;
  idxFmt: number;
  imgFmt: number;
  imgDataOff: number;
  subOff: number;
  imageSize?: number;
  bigMetrics?: { h: number; w: number; bx: number; by: number; adv: number };
  pairs?: Map<number, [number, number]>;
  gidIndex?: Map<number, number>;
}

interface EblcStrike {
  ppem: number;
  ascender: number;
  descender: number;
  subs: EblcSubtable[];
}

/**
 * Zero-dependency OpenType TTC/TTF embedded 1-bit monochrome bitmap font parser (EBLC/EBDT).
 * Extracts Microsoft's hand-hinted 1-bit bitmap strikes directly from system fonts
 * (SimSun CJK 12..17px, MS Gothic monospace 7..16px, Calibri/CalibriB 12..19px, MingLiU 11..20px)
 * so monochrome 400x300 RLCD text is razor-sharp with zero anti-aliasing artifacts.
 */
class EbdtFontFile {
  private readonly buf: Buffer;
  private readonly ebdtOff: number;
  private readonly cmapSegs: CmapSeg[];
  readonly strikes: Map<number, EblcStrike>;
  private readonly cache = new Map<number, GlyphBitmap | null>();

  constructor(filePath: string, faceIndex = 0) {
    this.buf = fs.readFileSync(filePath);
    let sfntOff = 0;
    if (this.buf.toString("ascii", 0, 4) === "ttcf") {
      const count = this.buf.readUInt32BE(8);
      sfntOff = this.buf.readUInt32BE(12 + Math.min(faceIndex, count - 1) * 4);
    }
    const numTables = this.buf.readUInt16BE(sfntOff + 4);
    const tables = new Map<string, { off: number; len: number }>();
    for (let i = 0; i < numTables; i++) {
      const o = sfntOff + 12 + i * 16;
      tables.set(this.buf.toString("ascii", o, o + 4), {
        off: this.buf.readUInt32BE(o + 8),
        len: this.buf.readUInt32BE(o + 12),
      });
    }
    const cmap = tables.get("cmap");
    const eblc = tables.get("EBLC");
    const ebdt = tables.get("EBDT");
    if (!cmap || !eblc || !ebdt) {
      throw new Error(`Font missing cmap/EBLC/EBDT tables: ${filePath}`);
    }
    this.ebdtOff = ebdt.off;
    this.cmapSegs = this.parseCmapFmt4(cmap.off);
    this.strikes = this.parseEblc(eblc.off);
  }

  private parseCmapFmt4(cmapOff: number): CmapSeg[] {
    const numEnc = this.buf.readUInt16BE(cmapOff + 2);
    let subOff = -1;
    for (let i = 0; i < numEnc; i++) {
      const o = cmapOff + 4 + i * 8;
      const pid = this.buf.readUInt16BE(o);
      const eid = this.buf.readUInt16BE(o + 2);
      const off = this.buf.readUInt32BE(o + 4);
      if ((pid === 3 && eid === 1) || (pid === 0 && eid === 3)) {
        if (this.buf.readUInt16BE(cmapOff + off) === 4) {
          subOff = cmapOff + off;
          if (pid === 3) break;
        }
      }
    }
    if (subOff < 0) return [];
    const segCount = this.buf.readUInt16BE(subOff + 6) >>> 1;
    const endCodeOff = subOff + 14;
    const startCodeOff = endCodeOff + segCount * 2 + 2;
    const idDeltaOff = startCodeOff + segCount * 2;
    const idRangeOff = idDeltaOff + segCount * 2;
    const segs: CmapSeg[] = [];
    for (let i = 0; i < segCount; i++) {
      segs.push({
        end: this.buf.readUInt16BE(endCodeOff + i * 2),
        start: this.buf.readUInt16BE(startCodeOff + i * 2),
        delta: this.buf.readInt16BE(idDeltaOff + i * 2),
        rangeOffset: this.buf.readUInt16BE(idRangeOff + i * 2),
        rangePos: idRangeOff + i * 2,
      });
    }
    return segs;
  }

  private glyphId(cp: number): number {
    if (cp > 0xffff) return 0;
    let lo = 0;
    let hi = this.cmapSegs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const s = this.cmapSegs[mid]!;
      if (cp < s.start) {
        hi = mid - 1;
      } else if (cp > s.end) {
        lo = mid + 1;
      } else {
        if (s.rangeOffset === 0) return (cp + s.delta) & 0xffff;
        const addr = s.rangePos + s.rangeOffset + (cp - s.start) * 2;
        const gid = this.buf.readUInt16BE(addr);
        return gid === 0 ? 0 : (gid + s.delta) & 0xffff;
      }
    }
    return 0;
  }

  private readMetrics(off: number): { h: number; w: number; bx: number; by: number; adv: number } {
    return {
      h: this.buf[off]!,
      w: this.buf[off + 1]!,
      bx: this.buf.readInt8(off + 2),
      by: this.buf.readInt8(off + 3),
      adv: this.buf[off + 4]!,
    };
  }

  private parseEblc(eblcOff: number): Map<number, EblcStrike> {
    const numSizes = this.buf.readUInt32BE(eblcOff + 4);
    const map = new Map<number, EblcStrike>();
    for (let i = 0; i < numSizes; i++) {
      const so = eblcOff + 8 + i * 48;
      const idxArrOff = this.buf.readUInt32BE(so);
      const numSub = this.buf.readUInt32BE(so + 8);
      const ascender = this.buf.readInt8(so + 12);
      const descender = this.buf.readInt8(so + 13);
      const ppemY = this.buf[so + 45]!;
      const bitDepth = this.buf[so + 46]!;
      if (bitDepth !== 1) continue;
      const subs: EblcSubtable[] = [];
      for (let j = 0; j < numSub; j++) {
        const a = eblcOff + idxArrOff + j * 8;
        const firstGid = this.buf.readUInt16BE(a);
        const lastGid = this.buf.readUInt16BE(a + 2);
        const addOff = this.buf.readUInt32BE(a + 4);
        const subOff = eblcOff + idxArrOff + addOff;
        const idxFmt = this.buf.readUInt16BE(subOff);
        const imgFmt = this.buf.readUInt16BE(subOff + 2);
        const imgDataOff = this.buf.readUInt32BE(subOff + 4);
        const sub: EblcSubtable = { firstGid, lastGid, idxFmt, imgFmt, imgDataOff, subOff };
        if (idxFmt === 2) {
          sub.imageSize = this.buf.readUInt32BE(subOff + 8);
          sub.bigMetrics = this.readMetrics(subOff + 12);
        } else if (idxFmt === 4) {
          const numGlyphs = this.buf.readUInt32BE(subOff + 8);
          const pairs = new Map<number, [number, number]>();
          for (let k = 0; k < numGlyphs; k++) {
            const po = subOff + 12 + k * 4;
            const g = this.buf.readUInt16BE(po);
            const o1 = this.buf.readUInt16BE(po + 2);
            const o2 = this.buf.readUInt16BE(po + 6);
            pairs.set(g, [o1, o2]);
          }
          sub.pairs = pairs;
        } else if (idxFmt === 5) {
          sub.imageSize = this.buf.readUInt32BE(subOff + 8);
          sub.bigMetrics = this.readMetrics(subOff + 12);
          const numGlyphs = this.buf.readUInt32BE(subOff + 20);
          const gidIndex = new Map<number, number>();
          for (let k = 0; k < numGlyphs; k++) {
            gidIndex.set(this.buf.readUInt16BE(subOff + 24 + k * 2), k);
          }
          sub.gidIndex = gidIndex;
        }
        subs.push(sub);
      }
      map.set(ppemY, { ppem: ppemY, ascender, descender, subs });
    }
    return map;
  }

  nearestSize(target: number): number | null {
    if (this.strikes.has(target)) return target;
    let best: number | null = null;
    let bestDiff = Infinity;
    for (const s of this.strikes.keys()) {
      const diff = Math.abs(s - target);
      if (diff < bestDiff || (diff === bestDiff && best !== null && s < best)) {
        best = s;
        bestDiff = diff;
      }
    }
    return best;
  }

  getGlyph(ppem: number, cp: number): GlyphBitmap | null {
    const key = (ppem << 20) | (cp & 0xfffff);
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    const strike = this.strikes.get(ppem);
    if (!strike) {
      this.cache.set(key, null);
      return null;
    }
    const gid = this.glyphId(cp);
    if (gid === 0) {
      this.cache.set(key, null);
      return null;
    }

    for (const s of strike.subs) {
      if (gid < s.firstGid || gid > s.lastGid) continue;
      let off1 = -1;
      let off2 = -1;
      let fixedMetrics: { h: number; w: number; bx: number; by: number; adv: number } | undefined;

      if (s.idxFmt === 1) {
        const idx = gid - s.firstGid;
        off1 = this.buf.readUInt32BE(s.subOff + 8 + idx * 4);
        off2 = this.buf.readUInt32BE(s.subOff + 8 + (idx + 1) * 4);
      } else if (s.idxFmt === 2 && s.imageSize !== undefined) {
        const idx = gid - s.firstGid;
        off1 = idx * s.imageSize;
        off2 = off1 + s.imageSize;
        fixedMetrics = s.bigMetrics;
      } else if (s.idxFmt === 3) {
        const idx = gid - s.firstGid;
        off1 = this.buf.readUInt16BE(s.subOff + 8 + idx * 2);
        off2 = this.buf.readUInt16BE(s.subOff + 8 + (idx + 1) * 2);
      } else if (s.idxFmt === 4 && s.pairs) {
        const pair = s.pairs.get(gid);
        if (!pair) continue;
        [off1, off2] = pair;
      } else if (s.idxFmt === 5 && s.gidIndex && s.imageSize !== undefined) {
        const k = s.gidIndex.get(gid);
        if (k === undefined) continue;
        off1 = k * s.imageSize;
        off2 = off1 + s.imageSize;
        fixedMetrics = s.bigMetrics;
      } else {
        continue;
      }

      if (off1 === off2) {
        const empty: GlyphBitmap = {
          w: 0,
          h: 0,
          bx: 0,
          by: 0,
          adv: fixedMetrics ? fixedMetrics.adv : Math.max(4, Math.floor(ppem / 2)),
          buf: null,
          dataOff: -1,
          bitAligned: false,
        };
        this.cache.set(key, empty);
        return empty;
      }

      const d = this.ebdtOff + s.imgDataOff + off1;
      let result: GlyphBitmap | null = null;
      if (s.imgFmt === 1) {
        const m = this.readMetrics(d);
        result = { ...m, buf: this.buf, dataOff: d + 5, bitAligned: false };
      } else if (s.imgFmt === 2) {
        const m = this.readMetrics(d);
        result = { ...m, buf: this.buf, dataOff: d + 5, bitAligned: true };
      } else if (s.imgFmt === 5 && fixedMetrics) {
        result = { ...fixedMetrics, buf: this.buf, dataOff: d, bitAligned: true };
      } else if (s.imgFmt === 6) {
        const m = this.readMetrics(d);
        result = { ...m, buf: this.buf, dataOff: d + 8, bitAligned: false };
      } else if (s.imgFmt === 7) {
        const m = this.readMetrics(d);
        result = { ...m, buf: this.buf, dataOff: d + 8, bitAligned: true };
      }
      if (result) {
        this.cache.set(key, result);
        return result;
      }
    }

    this.cache.set(key, null);
    return null;
  }
}

function makeCustomPixelGlyph(rows: string[], bx: number, by: number, adv: number): GlyphBitmap {
  const h = rows.length;
  const w = h > 0 ? rows[0]!.length : 0;
  const rowBytes = (w + 7) >>> 3;
  const data = new Uint8Array(h * rowBytes);
  for (let r = 0; r < h; r++) {
    const line = rows[r]!;
    for (let c = 0; c < w; c++) {
      if (line[c] === "#") {
        data[r * rowBytes + (c >>> 3)] = data[r * rowBytes + (c >>> 3)]! | (1 << (7 - (c & 7)));
      }
    }
  }
  return { w, h, bx, by, adv, buf: data, dataOff: 0, bitAligned: false };
}

/**
 * Singleton 1-bit bitmap font registry for the entire companion process.
 * Combines SimSun (CJK), MS Gothic (crisp monospace ASCII/symbols), Calibri/CalibriB
 * (crisp proportional sans-serif Latin), MingLiU (CJK fallback), plus custom crisp
 * 1-bit pixel UI glyphs (·, ●, ○, …) and lazy Skia fallback for rare Unicode/emoji.
 */
class MonoFontBank {
  private readonly simsun: EbdtFontFile | null;
  private readonly msgothic: EbdtFontFile | null;
  private readonly calibri: EbdtFontFile | null;
  private readonly calibrib: EbdtFontFile | null;
  private readonly mingliu: EbdtFontFile | null;
  private readonly fallbackCache = new Map<string, GlyphBitmap>();
  private readonly customGlyphs = new Map<string, GlyphBitmap>();
  private scratchCtx: SKRSContext2D | null = null;

  constructor() {
    const winDir = process.env["WINDIR"] || "C:\\Windows";
    const fontDir = path.join(winDir, "Fonts");
    const tryLoad = (name: string): EbdtFontFile | null => {
      const p = path.join(fontDir, name);
      if (!fs.existsSync(p)) return null;
      try {
        return new EbdtFontFile(p, 0);
      } catch {
        return null;
      }
    };

    this.simsun = tryLoad("simsun.ttc");
    this.msgothic = tryLoad("msgothic.ttc");
    this.calibri = tryLoad("calibri.ttf");
    this.calibrib = tryLoad("calibrib.ttf");
    this.mingliu = tryLoad("mingliu.ttc");

    // Hand-tuned crisp 1-bit UI symbols so separators and bullets look balanced at every size
    for (const sz of [10, 11, 12, 13, 14, 15, 16, 17]) {
      const midY = Math.round(sz * 0.44);
      // Compact crisp middle dot '·' (avoids SimSun's excessively wide 14px fullwidth gap)
      this.customGlyphs.set(
        `00b7:${sz}`,
        makeCustomPixelGlyph(["##", "##"], 2, midY, sz <= 12 ? 6 : 7),
      );
      // Filled circle bullet '●'
      this.customGlyphs.set(
        `25cf:${sz}`,
        makeCustomPixelGlyph(
          [".###.", "#####", "#####", "#####", ".###."],
          1,
          Math.round(sz * 0.56),
          sz <= 12 ? 8 : 9,
        ),
      );
      // Hollow circle bullet '○'
      this.customGlyphs.set(
        `25cb:${sz}`,
        makeCustomPixelGlyph(
          [".###.", "#...#", "#...#", "#...#", ".###."],
          1,
          Math.round(sz * 0.56),
          sz <= 12 ? 8 : 9,
        ),
      );
      // Compact crisp ellipsis '…'
      this.customGlyphs.set(
        `2026:${sz}`,
        sz <= 12
          ? makeCustomPixelGlyph(["#..#..#", "#..#..#"], 1, 2, 9)
          : makeCustomPixelGlyph(["##..##..##", "##..##..##"], 1, 2, 12),
      );
      // Crisp small cross '×'
      this.customGlyphs.set(
        `00d7:${sz}`,
        makeCustomPixelGlyph(
          ["#...#", ".#.#.", "..#..", ".#.#.", "#...#"],
          1,
          Math.round(sz * 0.56),
          7,
        ),
      );
      // Compact crisp degree ring '°' (avoids SimSun fullwidth gap before 'C')
      this.customGlyphs.set(
        `00b0:${sz}`,
        makeCustomPixelGlyph(
          [".##.", "#..#", "#..#", ".##."],
          1,
          Math.round(sz * 0.78),
          5,
        ),
      );
    }
  }

  private renderFallbackString(text: string, cacheKey: string, size: number, bold: boolean): GlyphBitmap {
    const cached = this.fallbackCache.get(cacheKey);
    if (cached) return cached;

    if (!this.scratchCtx) {
      this.scratchCtx = createCanvas(48, 48).getContext("2d");
    }
    const ctx = this.scratchCtx;
    const sz = Math.max(8, Math.min(32, Math.round(size)));
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, 48, 48);
    ctx.fillStyle = "#000000";
    ctx.font = `${bold ? "bold " : ""}${sz}px "SimSun", "Microsoft YaHei", Consolas, sans-serif`;
    const adv = Math.max(4, Math.min(36, Math.round(ctx.measureText(text).width)));
    const baseline = 32;
    ctx.fillText(text, 4, baseline);
    const rgba = ctx.getImageData(0, 0, 48, 48).data;

    let minX = 48;
    let maxX = -1;
    let minY = 48;
    let maxY = -1;
    for (let y = 0; y < 48; y++) {
      for (let x = 0; x < 48; x++) {
        const p = (y * 48 + x) * 4;
        const lv = (rgba[p]! * 77 + rgba[p + 1]! * 150 + rgba[p + 2]! * 29) >>> 8;
        if (lv < 155) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }

    if (maxX < minX) {
      const empty: GlyphBitmap = { w: 0, h: 0, bx: 0, by: 0, adv, buf: null, dataOff: -1, bitAligned: false };
      this.fallbackCache.set(cacheKey, empty);
      return empty;
    }

    const w = maxX - minX + 1;
    const h = maxY - minY + 1;
    const rowBytes = (w + 7) >>> 3;
    const data = new Uint8Array(h * rowBytes);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = ((minY + y) * 48 + (minX + x)) * 4;
        const lv = (rgba[p]! * 77 + rgba[p + 1]! * 150 + rgba[p + 2]! * 29) >>> 8;
        if (lv < 155) {
          data[y * rowBytes + (x >>> 3)] = data[y * rowBytes + (x >>> 3)]! | (1 << (7 - (x & 7)));
        }
      }
    }

    const glyph: GlyphBitmap = {
      w,
      h,
      bx: minX - 4,
      by: baseline - minY,
      adv,
      buf: data,
      dataOff: 0,
      bitAligned: false,
    };
    this.fallbackCache.set(cacheKey, glyph);
    return glyph;
  }

  private renderFallbackGlyph(cp: number, size: number, bold: boolean): GlyphBitmap {
    const key = `${cp}:${size}:${bold ? 1 : 0}`;
    return this.renderFallbackString(String.fromCodePoint(cp), key, size, bold);
  }

  lookupGrapheme(grapheme: string, size: number, bold: boolean): GlyphBitmap {
    const ppem = Math.max(8, Math.min(20, Math.round(size)));
    const key = `g:${grapheme}:${ppem}:${bold ? 1 : 0}`;
    return this.renderFallbackString(grapheme, key, ppem, bold);
  }

  lookup(cp: number, size: number, mono: boolean, bold: boolean): GlyphBitmap {
    const ppem = Math.max(8, Math.min(20, Math.round(size)));

    if (cp === 0x20) {
      const adv = mono ? Math.max(4, Math.floor(ppem / 2)) : Math.max(3, Math.round(ppem * 0.34));
      return { w: 0, h: 0, bx: 0, by: 0, adv, buf: null, dataOff: -1, bitAligned: false };
    }

    // Crisp custom UI symbols (unless strict monospace terminal grid needs native width)
    if (!mono || cp === 0x00b7 || cp === 0x2026 || cp === 0x25cf || cp === 0x25cb) {
      const customKey = `${cp.toString(16).padStart(4, "0")}:${Math.max(10, Math.min(17, ppem))}`;
      const cg = this.customGlyphs.get(customKey);
      if (cg) return cg;
    }

    const isAscii = cp >= 0x21 && cp <= 0x7e;

    if (isAscii) {
      if (mono) {
        if (this.msgothic) {
          const msSize = this.msgothic.nearestSize(ppem);
          if (msSize !== null) {
            const g = this.msgothic.getGlyph(msSize, cp);
            if (g) return g;
          }
        }
      } else {
        // Proportional modern sans-serif Latin (Calibri / Calibri Bold 1-bit EBDT)
        const latFont = bold ? (this.calibrib ?? this.calibri) : this.calibri;
        if (latFont) {
          // Calibri EBDT strikes: 12, 13, 15, 16, 17, 19. Map 14 -> 15 (harmonizes with 14px SimSun x-height!)
          const preferred = ppem === 14 ? 15 : ppem;
          const cSize = latFont.nearestSize(preferred);
          if (cSize !== null && Math.abs(cSize - preferred) <= 2) {
            const g = latFont.getGlyph(cSize, cp);
            if (g) return g;
          }
        }
        if (this.msgothic) {
          const msSize = this.msgothic.nearestSize(ppem);
          if (msSize !== null) {
            const g = this.msgothic.getGlyph(msSize, cp);
            if (g) return g;
          }
        }
      }
    } else {
      // CJK & fullwidth punctuation: SimSun hand-crafted 1-bit EBDT (12..17px)
      if (this.simsun) {
        const sSize = this.simsun.nearestSize(Math.max(12, Math.min(17, ppem)));
        if (sSize !== null) {
          const g = this.simsun.getGlyph(sSize, cp);
          if (g) return g;
        }
      }
      // Fallback 1: MS Gothic (box-drawing, arrows, technical symbols)
      if (this.msgothic) {
        const msSize = this.msgothic.nearestSize(ppem);
        if (msSize !== null) {
          const g = this.msgothic.getGlyph(msSize, cp);
          if (g) return g;
        }
      }
      // Fallback 2: MingLiU (Traditional Chinese / rare CJK)
      if (this.mingliu) {
        const mlSize = this.mingliu.nearestSize(ppem);
        if (mlSize !== null) {
          const g = this.mingliu.getGlyph(mlSize, cp);
          if (g) return g;
        }
      }
    }

    return this.renderFallbackGlyph(cp, ppem, bold);
  }
}

let sharedBank: MonoFontBank | null = null;
function getFontBank(): MonoFontBank {
  if (!sharedBank) {
    sharedBank = new MonoFontBank();
  }
  return sharedBank;
}

/**
 * Pure 1-bit monochrome 400x300 framebuffer canvas backed by native EBDT bitmap fonts.
 * Produces 100% pixel-exact, anti-alias-free frames for the ST7305 reflective display
 * AND pixel-identical WYSIWYG 1-bit PNG previews for the local Web UI.
 */
export class PixelCanvas {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
  private readonly bank: MonoFontBank;

  constructor(width = PANEL_WIDTH, height = PANEL_HEIGHT) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8Array(width * height);
    this.pixels.fill(255);
    this.bank = getFontBank();
  }

  clear(white = true): void {
    this.pixels.fill(white ? 255 : 0);
  }

  setPixel(x: number, y: number, black = true): void {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= this.width || iy < 0 || iy >= this.height) return;
    this.pixels[iy * this.width + ix] = black ? 0 : 255;
  }

  fillRect(x: number, y: number, w: number, h: number, black = true): void {
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(this.width, Math.round(x + w));
    const y1 = Math.min(this.height, Math.round(y + h));
    if (x0 >= x1 || y0 >= y1) return;
    const v = black ? 0 : 255;
    for (let py = y0; py < y1; py++) {
      this.pixels.fill(v, py * this.width + x0, py * this.width + x1);
    }
  }

  strokeRect(x: number, y: number, w: number, h: number, black = true, lineWidth = 1): void {
    const lw = Math.max(1, Math.round(lineWidth));
    const rx = Math.round(x);
    const ry = Math.round(y);
    const rw = Math.round(w);
    const rh = Math.round(h);
    if (rw <= 0 || rh <= 0) return;
    this.fillRect(rx, ry, rw, lw, black);
    this.fillRect(rx, ry + rh - lw, rw, lw, black);
    this.fillRect(rx, ry, lw, rh, black);
    this.fillRect(rx + rw - lw, ry, lw, rh, black);
  }

  drawHLine(x: number, y: number, len: number, black = true, thickness = 1): void {
    this.fillRect(x, y, len, thickness, black);
  }

  drawVLine(x: number, y: number, len: number, black = true, thickness = 1): void {
    this.fillRect(x, y, thickness, len, black);
  }

  drawLine(x0: number, y0: number, x1: number, y1: number, black = true): void {
    let ix0 = Math.round(x0);
    let iy0 = Math.round(y0);
    const ix1 = Math.round(x1);
    const iy1 = Math.round(y1);
    const dx = Math.abs(ix1 - ix0);
    const dy = -Math.abs(iy1 - iy0);
    const sx = ix0 < ix1 ? 1 : -1;
    const sy = iy0 < iy1 ? 1 : -1;
    let err = dx + dy;
    const v = black ? 0 : 255;
    while (true) {
      if (ix0 >= 0 && ix0 < this.width && iy0 >= 0 && iy0 < this.height) {
        this.pixels[iy0 * this.width + ix0] = v;
      }
      if (ix0 === ix1 && iy0 === iy1) break;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        ix0 += sx;
      }
      if (e2 <= dx) {
        err += dx;
        iy0 += sy;
      }
    }
  }

  measureText(text: string, size: number, opts?: DrawTextOptions): number {
    const mono = opts?.mono ?? false;
    const bold = opts?.bold ?? false;
    let w = 0;
    for (const ch of text) {
      const cp = ch.codePointAt(0) ?? 0x20;
      const g = this.bank.lookup(cp, size, mono, bold);
      w += g.adv;
    }
    return w;
  }

  fitText(
    text: string,
    maxWidth: number,
    size: number,
    opts?: DrawTextOptions,
  ): { text: string; width: number; truncated: boolean } {
    const fullW = this.measureText(text, size, opts);
    if (fullW <= maxWidth) {
      return { text, width: fullW, truncated: false };
    }
    const chars = Array.from(text);
    const ellipsis = "…";
    const ellW = this.measureText(ellipsis, size, opts);
    const mono = opts?.mono ?? false;
    const bold = opts?.bold ?? false;
    let accW = 0;
    let take = 0;
    for (let i = 0; i < chars.length; i++) {
      const cp = chars[i]!.codePointAt(0) ?? 0x20;
      const cw = this.bank.lookup(cp, size, mono, bold).adv;
      if (accW + cw + ellW > maxWidth) break;
      accW += cw;
      take = i + 1;
    }
    return {
      text: chars.slice(0, take).join("") + ellipsis,
      width: accW + ellW,
      truncated: true,
    };
  }

  private blitGlyph(
    g: GlyphBitmap,
    x: number,
    baselineY: number,
    black: boolean,
    clipRight: number,
    fauxBoldAscii: boolean,
  ): void {
    if (!g.buf || g.dataOff < 0 || g.w <= 0 || g.h <= 0) return;
    const gx0 = x + g.bx;
    const gy0 = baselineY - g.by;
    const ink = black ? 0 : 255;
    const maxRight = Math.min(this.width, clipRight);

    if (g.bitAligned) {
      let bitIdx = 0;
      for (let r = 0; r < g.h; r++) {
        const py = gy0 + r;
        const rowOff = py * this.width;
        for (let c = 0; c < g.w; c++) {
          const bit = (g.buf[g.dataOff + (bitIdx >>> 3)]! >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
          if (!bit || py < 0 || py >= this.height) continue;
          const px = gx0 + c;
          if (px >= 0 && px < maxRight) this.pixels[rowOff + px] = ink;
          if (fauxBoldAscii && px + 1 >= 0 && px + 1 < maxRight) this.pixels[rowOff + px + 1] = ink;
        }
      }
    } else {
      const rowBytes = (g.w + 7) >>> 3;
      for (let r = 0; r < g.h; r++) {
        const py = gy0 + r;
        if (py < 0 || py >= this.height) continue;
        const srcRow = g.dataOff + r * rowBytes;
        const dstRow = py * this.width;
        for (let c = 0; c < g.w; c++) {
          const bit = (g.buf[srcRow + (c >>> 3)]! >>> (7 - (c & 7))) & 1;
          if (!bit) continue;
          const px = gx0 + c;
          if (px >= 0 && px < maxRight) this.pixels[dstRow + px] = ink;
          if (fauxBoldAscii && px + 1 >= 0 && px + 1 < maxRight) this.pixels[dstRow + px + 1] = ink;
        }
      }
    }
  }

  drawText(
    text: string,
    x: number,
    baselineY: number,
    size: number,
    opts?: DrawTextOptions,
  ): number {
    const black = opts?.black ?? true;
    const mono = opts?.mono ?? false;
    const bold = opts?.bold ?? false;
    const clipRight = opts?.clipRight ?? this.width;
    let cx = Math.round(x);
    const by0 = Math.round(baselineY);

    for (const ch of text) {
      if (cx >= clipRight) break;
      const cp = ch.codePointAt(0) ?? 0x20;
      const g = this.bank.lookup(cp, size, mono, bold);
      // Only mono bold uses 1px horizontal embolden on ASCII (proportional bold uses native CalibriB; CJK never faux-bolded!)
      const fauxBold = mono && bold && cp >= 0x21 && cp <= 0x7e;
      this.blitGlyph(g, cx, by0, black, clipRight, fauxBold);
      cx += g.adv;
    }
    return cx - Math.round(x);
  }

  /**
   * Draw a single character or multi-codepoint grapheme cluster (NFC-normalized first)
   * cleanly centered/aligned inside a fixed terminal cell.
   */
  drawCellChar(
    ch: string,
    cellX: number,
    cellY: number,
    cellW: number,
    cellH: number,
    fontSize: number,
    opts?: { black?: boolean; bold?: boolean },
  ): void {
    const normalized = ch.normalize("NFC");
    const cps = Array.from(normalized);
    if (cps.length === 0) return;

    const black = opts?.black ?? true;
    const bold = opts?.bold ?? false;
    const baselineY = Math.round(cellY + cellH * 0.8);

    if (cps.length === 1) {
      const cp = cps[0]!.codePointAt(0) ?? 0x20;
      if (cp === 0x20) return;
      const isAscii = cp >= 0x21 && cp <= 0x7e;
      const g = this.bank.lookup(cp, fontSize, true, bold);
      // Center narrow glyphs slightly inside wide cells (e.g. 8px glyph inside 9px large cell)
      const offsetX = g.adv < cellW ? Math.floor((cellW - g.adv) / 2) : 0;
      this.blitGlyph(g, Math.round(cellX) + offsetX, baselineY, black, Math.round(cellX + cellW), bold && isAscii);
      return;
    }

    // Multi-codepoint grapheme cluster (non-composable combining marks, variation selectors, ZWJ)
    const g = this.bank.lookupGrapheme(normalized, fontSize, bold);
    const offsetX = g.adv < cellW ? Math.floor((cellW - g.adv) / 2) : 0;
    this.blitGlyph(g, Math.round(cellX) + offsetX, baselineY, black, Math.round(cellX + cellW), false);
  }

  toSt7305(): Uint8Array {
    return monoToSt7305(this.pixels);
  }

  toPng(): Buffer {
    const canvas = createCanvas(this.width, this.height);
    const ctx = canvas.getContext("2d");
    const img = ctx.createImageData(this.width, this.height);
    const dst = img.data;
    const src = this.pixels;
    for (let i = 0, p = 0; i < src.length; i++, p += 4) {
      const v = src[i]!;
      dst[p] = v;
      dst[p + 1] = v;
      dst[p + 2] = v;
      dst[p + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    return canvas.toBuffer("image/png");
  }
}
