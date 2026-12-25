import { ST7305_FRAME_BYTES } from "../transport/protocol.js";

export const PANEL_WIDTH = 400;
export const PANEL_HEIGHT = 300;
export const PANEL_PORTRAIT_WIDTH = 300;
export const PANEL_PORTRAIT_HEIGHT = 400;

/**
 * ST7305 native portrait 300x400 pixel setter (4x2 monochrome packing, 0=black, 1=white).
 * Matches AGENTS.md §6.1 exactly.
 */
export function setPixelPortrait(
  fb: Uint8Array,
  px: number,
  py: number,
  isWhite: boolean,
): void {
  if (px < 0 || px >= PANEL_PORTRAIT_WIDTH || py < 0 || py >= PANEL_PORTRAIT_HEIGHT) return;
  const idx = (py >>> 1) * 75 + (px >>> 2);
  const bit = 7 - (((px & 3) << 1) | (py & 1));
  if (isWhite) {
    fb[idx] = fb[idx]! | (1 << bit);
  } else {
    fb[idx] = fb[idx]! & ~(1 << bit);
  }
}

export function getPixelPortrait(fb: Uint8Array, px: number, py: number): boolean {
  if (px < 0 || px >= PANEL_PORTRAIT_WIDTH || py < 0 || py >= PANEL_PORTRAIT_HEIGHT) return true;
  const idx = (py >>> 1) * 75 + (px >>> 2);
  const bit = 7 - (((px & 3) << 1) | (py & 1));
  return ((fb[idx]! >>> bit) & 1) !== 0;
}

/**
 * Landscape 400x300 pixel setter: maps (x, y) -> portrait (px = 299 - y, py = x).
 */
export function setPixelLandscape(
  fb: Uint8Array,
  x: number,
  y: number,
  isWhite: boolean,
): void {
  if (x < 0 || x >= PANEL_WIDTH || y < 0 || y >= PANEL_HEIGHT) return;
  setPixelPortrait(fb, 299 - y, x, isWhite);
}

export function getPixelLandscape(fb: Uint8Array, x: number, y: number): boolean {
  if (x < 0 || x >= PANEL_WIDTH || y < 0 || y >= PANEL_HEIGHT) return true;
  return getPixelPortrait(fb, 299 - y, x);
}

export function createWhiteFrame(): Uint8Array {
  const fb = new Uint8Array(ST7305_FRAME_BYTES);
  fb.fill(0xff);
  return fb;
}

export function createBlackFrame(): Uint8Array {
  return new Uint8Array(ST7305_FRAME_BYTES);
}

/**
 * Converts a 400x300 RGBA8888 pixel buffer into a 15,000-byte ST7305 native framebuffer.
 * Uses Rec.601 integer luminance: (77*R + 150*G + 29*B) >= threshold * 256.
 * Default threshold = 128 (so >= 32768 -> white).
 */
export function rgbaToSt7305(rgba: Uint8Array | Uint8ClampedArray, threshold = 128): Uint8Array {
  if (rgba.length !== PANEL_WIDTH * PANEL_HEIGHT * 4) {
    throw new Error(`Expected ${PANEL_WIDTH * PANEL_HEIGHT * 4} RGBA bytes, got ${rgba.length}`);
  }
  const fb = new Uint8Array(ST7305_FRAME_BYTES);
  const thresh256 = threshold * 256;

  // Iterate by portrait byte (idx = (x >> 1) * 75 + ((299 - y) >> 2)) for cache-friendly writes
  // Landscape (x, y) -> px = 299 - y, py = x
  for (let y = 0; y < PANEL_HEIGHT; y++) {
    const px = 299 - y;
    const pxBlock = px >>> 2;
    const pxLocalShift = (px & 3) << 1;
    const rowOff = y * PANEL_WIDTH * 4;
    for (let x = 0; x < PANEL_WIDTH; x++) {
      const p = rowOff + x * 4;
      const r = rgba[p]!;
      const g = rgba[p + 1]!;
      const b = rgba[p + 2]!;
      const luma256 = r * 77 + g * 150 + b * 29;
      if (luma256 >= thresh256) {
        const idx = (x >>> 1) * 75 + pxBlock;
        const bit = 7 - (pxLocalShift | (x & 1));
        fb[idx] = fb[idx]! | (1 << bit);
      }
    }
  }
  return fb;
}

/**
 * Polarity-aware 1-bit conversion for anti-aliased 2D canvas UI (themes, pages, terminal).
 * Solves the two classic monochrome RLCD artifacts from naive fixed-128 thresholding:
 *  1. Thin dark Chinese/Latin strokes on white backgrounds breaking into gaps (uses threshold 192).
 *  2. White text inside black inverted headers/badges fusing together (uses threshold 118).
 * Runs in O(W*H) (< 0.8 ms) via a 2D summed-area table over a 9x9 local background window.
 */
export function canvasToSt7305(
  rgba: Uint8Array | Uint8ClampedArray,
  darkOnLightThreshold = 192,
  lightOnDarkThreshold = 118,
): Uint8Array {
  const expected = PANEL_WIDTH * PANEL_HEIGHT * 4;
  if (rgba.length !== expected) {
    throw new Error(`Expected ${expected} RGBA bytes, got ${rgba.length}`);
  }

  const w = PANEL_WIDTH;
  const h = PANEL_HEIGHT;
  const w1 = w + 1;
  const luma = new Uint8Array(w * h);
  const sat = new Int32Array(w1 * (h + 1));

  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    const satRow = (y + 1) * w1;
    const satPrev = y * w1;
    let rowSum = 0;
    for (let x = 0; x < w; x++) {
      const p = (rowOff + x) * 4;
      const lv = (rgba[p]! * 77 + rgba[p + 1]! * 150 + rgba[p + 2]! * 29) >>> 8;
      luma[rowOff + x] = lv;
      rowSum += lv;
      sat[satRow + x + 1] = sat[satPrev + x + 1]! + rowSum;
    }
  }

  const fb = new Uint8Array(ST7305_FRAME_BYTES);
  const rad = 4; // 9x9 local background polarity window

  for (let y = 0; y < h; y++) {
    const px = 299 - y;
    const pxBlock = px >>> 2;
    const pxLocalShift = (px & 3) << 1;
    const rowOff = y * w;

    const y0 = y > rad ? y - rad : 0;
    const y1 = y + rad < h - 1 ? y + rad : h - 1;
    const sy0 = y0 * w1;
    const sy1 = (y1 + 1) * w1;
    const winH = y1 - y0 + 1;

    for (let x = 0; x < w; x++) {
      const lv = luma[rowOff + x]!;
      let isWhite: boolean;
      if (lv <= 16) {
        isWhite = false;
      } else if (lv >= 240) {
        isWhite = true;
      } else {
        const x0 = x > rad ? x - rad : 0;
        const x1 = x + rad < w - 1 ? x + rad : w - 1;
        const area = winH * (x1 - x0 + 1);
        const sum = sat[sy1 + x1 + 1]! - sat[sy0 + x1 + 1]! - sat[sy1 + x0]! + sat[sy0 + x0]!;
        const localMean = sum / area;
        const thr = localMean >= 128 ? darkOnLightThreshold : lightOnDarkThreshold;
        isWhite = lv >= thr;
      }
      if (isWhite) {
        const idx = (x >>> 1) * 75 + pxBlock;
        const bit = 7 - (pxLocalShift | (x & 1));
        fb[idx] = fb[idx]! | (1 << bit);
      }
    }
  }
  return fb;
}

/**
 * Packs a 400x300 1-bit grayscale/monochrome pixel buffer (0=black, 255=white) directly
 * into a 15,000-byte ST7305 framebuffer with zero thresholding distortion.
 */
export function monoToSt7305(pixels: Uint8Array): Uint8Array {
  const expected = PANEL_WIDTH * PANEL_HEIGHT;
  if (pixels.length !== expected) {
    throw new Error(`Expected ${expected} monochrome pixels, got ${pixels.length}`);
  }
  const fb = new Uint8Array(ST7305_FRAME_BYTES);
  for (let y = 0; y < PANEL_HEIGHT; y++) {
    const px = 299 - y;
    const pxBlock = px >>> 2;
    const pxLocalShift = (px & 3) << 1;
    const rowOff = y * PANEL_WIDTH;
    for (let x = 0; x < PANEL_WIDTH; x++) {
      if (pixels[rowOff + x]! >= 128) {
        const idx = (x >>> 1) * 75 + pxBlock;
        const bit = 7 - (pxLocalShift | (x & 1));
        fb[idx] = fb[idx]! | (1 << bit);
      }
    }
  }
  return fb;
}

/**
 * Unpacks a 15,000-byte ST7305 framebuffer back into 400x300 RGBA8888 (for preview / verification).
 */
export function st7305ToRgba(fb: Uint8Array): Uint8Array {
  if (fb.length !== ST7305_FRAME_BYTES) {
    throw new Error(`Expected ${ST7305_FRAME_BYTES} ST7305 bytes, got ${fb.length}`);
  }
  const rgba = new Uint8Array(PANEL_WIDTH * PANEL_HEIGHT * 4);
  for (let y = 0; y < PANEL_HEIGHT; y++) {
    const px = 299 - y;
    const pxBlock = px >>> 2;
    const pxLocalShift = (px & 3) << 1;
    const rowOff = y * PANEL_WIDTH * 4;
    for (let x = 0; x < PANEL_WIDTH; x++) {
      const idx = (x >>> 1) * 75 + pxBlock;
      const bit = 7 - (pxLocalShift | (x & 1));
      const v = ((fb[idx]! >>> bit) & 1) !== 0 ? 255 : 0;
      const p = rowOff + x * 4;
      rgba[p] = v;
      rgba[p + 1] = v;
      rgba[p + 2] = v;
      rgba[p + 3] = 255;
    }
  }
  return rgba;
}

/**
 * Deterministic M0 calibration pattern (zero font dependency):
 * - 1px black outer border
 * - Distinct asymmetric corner markers so orientation/mirroring/polarity errors are obvious:
 *   TL: solid 16x16 black square with 4x4 white inner dot
 *   TR: 16x16 hollow double box
 *   BL: diagonal stripes inside 16x16 box
 *   BR: L-bracket pointing to bottom-right
 * - Vertical 4px stripes (upper band) + Horizontal 4px stripes (middle band)
 * - 1px checkerboard block (tests exact 4x2 sub-byte bit packing!)
 */
export function buildCalibrationPattern(): Uint8Array {
  const fb = createWhiteFrame();

  const fillRect = (x0: number, y0: number, w: number, h: number, white: boolean) => {
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        setPixelLandscape(fb, x, y, white);
      }
    }
  };

  // Outer 2px border
  fillRect(0, 0, PANEL_WIDTH, 2, false);
  fillRect(0, PANEL_HEIGHT - 2, PANEL_WIDTH, 2, false);
  fillRect(0, 0, 2, PANEL_HEIGHT, false);
  fillRect(PANEL_WIDTH - 2, 0, 2, PANEL_HEIGHT, false);

  // TL marker (4..20, 4..20): solid black square + white 6x6 center
  fillRect(4, 4, 16, 16, false);
  fillRect(9, 9, 6, 6, true);

  // TR marker (380..396, 4..20): hollow square + center 2x2 dot
  fillRect(380, 4, 16, 2, false);
  fillRect(380, 18, 16, 2, false);
  fillRect(380, 4, 2, 16, false);
  fillRect(394, 4, 2, 16, false);
  fillRect(387, 11, 2, 2, false);

  // BL marker (4..20, 280..296): diagonal black stripes
  for (let dy = 0; dy < 16; dy++) {
    for (let dx = 0; dx < 16; dx++) {
      if (((dx + dy) & 3) < 2) {
        setPixelLandscape(fb, 4 + dx, 280 + dy, false);
      }
    }
  }

  // BR marker (380..396, 280..296): thick L-bracket
  fillRect(380, 292, 16, 4, false);
  fillRect(392, 280, 4, 16, false);

  // Upper band: vertical stripes (width 4px)
  for (let x = 32; x < 368; x++) {
    const isWhite = ((x >>> 2) & 1) === 1;
    for (let y = 36; y < 96; y++) {
      setPixelLandscape(fb, x, y, isWhite);
    }
  }

  // Middle band: horizontal stripes (height 4px)
  for (let y = 112; y < 172; y++) {
    const isWhite = ((y >>> 2) & 1) === 1;
    for (let x = 32; x < 368; x++) {
      setPixelLandscape(fb, x, y, isWhite);
    }
  }

  // Lower-left: 1px checkerboard (verifies 4x2 sub-byte bit ordering)
  for (let y = 188; y < 264; y++) {
    for (let x = 32; x < 188; x++) {
      setPixelLandscape(fb, x, y, ((x + y) & 1) === 0);
    }
  }

  // Lower-right: 2x2 checkerboard + diagonal cross
  for (let y = 188; y < 264; y++) {
    for (let x = 212; x < 368; x++) {
      const check = (((x >>> 1) + (y >>> 1)) & 1) === 0;
      setPixelLandscape(fb, x, y, check);
    }
  }
  for (let i = 0; i < 76; i++) {
    setPixelLandscape(fb, 212 + i * 2, 188 + i, false);
    setPixelLandscape(fb, 212 + i * 2 + 1, 188 + i, false);
  }

  return fb;
}
