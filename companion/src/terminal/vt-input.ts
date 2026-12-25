import { PANEL_WIDTH } from "../renderer/st7305.js";
import type { TerminalGeometry } from "./types.js";

export type MouseTrackingMode = "none" | "x10" | "vt200" | "drag" | "any";

export interface TerminalInputModes {
  mouseTrackingMode: MouseTrackingMode;
  bracketedPasteMode: boolean;
  applicationCursorKeysMode: boolean;
}

export interface TerminalCellCoord {
  col: number;
  row: number;
}

export interface TerminalSelectionRange {
  start: TerminalCellCoord;
  end: TerminalCellCoord;
}

export interface TerminalKeyInput {
  /** Web DOM KeyboardEvent.key value (e.g. "ArrowUp", "Enter", "a", "F5") */
  key?: string;
  /** Win32 Virtual-Key code (VK_*) */
  vk?: number;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  appCursor?: boolean;
}

export interface TerminalMouseInput {
  button: 0 | 1 | 2 | "wheel_up" | "wheel_down" | "move";
  action: "press" | "release" | "move";
  col0: number;
  row0: number;
  shift?: boolean;
  alt?: boolean;
  ctrl?: boolean;
}

// Win32 Virtual-Key constants
export const VK_BACK = 0x08;
export const VK_TAB = 0x09;
export const VK_RETURN = 0x0d;
export const VK_ESCAPE = 0x1b;
export const VK_SPACE = 0x20;
export const VK_PRIOR = 0x21; // PageUp
export const VK_NEXT = 0x22; // PageDown
export const VK_END = 0x23;
export const VK_HOME = 0x24;
export const VK_LEFT = 0x25;
export const VK_UP = 0x26;
export const VK_RIGHT = 0x27;
export const VK_DOWN = 0x28;
export const VK_INSERT = 0x2d;
export const VK_DELETE = 0x2e;
export const VK_F1 = 0x70;
export const VK_F12 = 0x7b;

/**
 * Computes the exact top-left origin of the terminal grid on the 400x300 RLCD panel,
 * matching TerminalCanvasRenderer.render().
 */
export function getTerminalGridOrigin(geom: TerminalGeometry): { originX: number; originY: number } {
  const gridW = geom.cols * geom.cellW;
  return {
    originX: Math.max(0, Math.floor((PANEL_WIDTH - gridW) / 2)),
    originY: geom.headerH + 2,
  };
}

/**
 * Maps a 400x300 RLCD pixel coordinate into a clamped 0-indexed terminal cell (col, row).
 * Returns null if the pointer is inside the top header bar.
 */
export function pixelToTerminalCell(
  px: number,
  py: number,
  geom: TerminalGeometry,
  termCols: number,
  termRows: number,
): TerminalCellCoord | null {
  const { originX, originY } = getTerminalGridOrigin(geom);
  if (py < originY) return null;
  const maxCols = Math.max(1, Math.min(geom.cols, termCols));
  const maxRows = Math.max(1, Math.min(geom.rows, termRows));
  const rawCol = Math.floor((px - originX) / geom.cellW);
  const rawRow = Math.floor((py - originY) / geom.cellH);
  return {
    col: Math.max(0, Math.min(maxCols - 1, rawCol)),
    row: Math.max(0, Math.min(maxRows - 1, rawRow)),
  };
}

function xtermModifierCode(shift: boolean, alt: boolean, ctrl: boolean): number {
  let mod = 1;
  if (shift) mod += 1;
  if (alt) mod += 2;
  if (ctrl) mod += 4;
  return mod;
}

function csiWithModifier(letter: string, mod: number, appCursor: boolean): string {
  if (mod > 1) return `\x1b[1;${mod}${letter}`;
  return appCursor ? `\x1bO${letter}` : `\x1b[${letter}`;
}

function tildeWithModifier(num: number, mod: number): string {
  return mod > 1 ? `\x1b[${num};${mod}~` : `\x1b[${num}~`;
}

function vkToCanonicalKey(vk: number): string | null {
  switch (vk) {
    case VK_RETURN:
      return "Enter";
    case VK_BACK:
      return "Backspace";
    case VK_TAB:
      return "Tab";
    case VK_ESCAPE:
      return "Escape";
    case VK_UP:
      return "ArrowUp";
    case VK_DOWN:
      return "ArrowDown";
    case VK_RIGHT:
      return "ArrowRight";
    case VK_LEFT:
      return "ArrowLeft";
    case VK_HOME:
      return "Home";
    case VK_END:
      return "End";
    case VK_PRIOR:
      return "PageUp";
    case VK_NEXT:
      return "PageDown";
    case VK_INSERT:
      return "Insert";
    case VK_DELETE:
      return "Delete";
    case VK_SPACE:
      return " ";
    default:
      if (vk >= VK_F1 && vk <= VK_F12) {
        return `F${vk - VK_F1 + 1}`;
      }
      if (vk >= 0x41 && vk <= 0x5a) {
        return String.fromCharCode(vk + 32); // 'a'..'z'
      }
      if (vk >= 0x30 && vk <= 0x39) {
        return String.fromCharCode(vk); // '0'..'9'
      }
      if (vk === 0xdb) return "[";
      if (vk === 0xdc) return "\\";
      if (vk === 0xdd) return "]";
      if (vk === 0xbd) return "-";
      return null;
  }
}

/**
 * Encodes a keyboard event (from Win32 WM_KEYDOWN or browser KeyboardEvent) into a VT100/xterm escape sequence.
 * Returns null if the event is a plain printable character that should be delivered via WM_CHAR / IME instead
 * (when called from Win32 WM_KEYDOWN, pass `onlySpecialOrCombo: true` so WM_CHAR handles printable text & IME).
 */
export function encodeKeyToVt(
  evt: TerminalKeyInput,
  options?: { onlySpecialOrCombo?: boolean },
): string | null {
  const shift = Boolean(evt.shift);
  const alt = Boolean(evt.alt);
  const ctrl = Boolean(evt.ctrl);
  const appCursor = Boolean(evt.appCursor);
  const mod = xtermModifierCode(shift, alt, ctrl);

  const key = evt.key ?? (typeof evt.vk === "number" ? vkToCanonicalKey(evt.vk) : null);
  if (!key) return null;

  switch (key) {
    case "Enter":
      return alt ? "\x1b\r" : "\r";
    case "Backspace":
      if (ctrl) return "\x08";
      return alt ? "\x1b\x7f" : "\x7f";
    case "Tab":
      return shift ? "\x1b[Z" : "\t";
    case "Escape":
      return "\x1b";
    case "ArrowUp":
      return csiWithModifier("A", mod, appCursor);
    case "ArrowDown":
      return csiWithModifier("B", mod, appCursor);
    case "ArrowRight":
      return csiWithModifier("C", mod, appCursor);
    case "ArrowLeft":
      return csiWithModifier("D", mod, appCursor);
    case "Home":
      return csiWithModifier("H", mod, false);
    case "End":
      return csiWithModifier("F", mod, false);
    case "Insert":
      return tildeWithModifier(2, mod);
    case "Delete":
      return tildeWithModifier(3, mod);
    case "PageUp":
      return tildeWithModifier(5, mod);
    case "PageDown":
      return tildeWithModifier(6, mod);
    case "F1":
      return mod > 1 ? `\x1b[1;${mod}P` : "\x1bOP";
    case "F2":
      return mod > 1 ? `\x1b[1;${mod}Q` : "\x1bOQ";
    case "F3":
      return mod > 1 ? `\x1b[1;${mod}R` : "\x1bOR";
    case "F4":
      return mod > 1 ? `\x1b[1;${mod}S` : "\x1bOS";
    case "F5":
      return tildeWithModifier(15, mod);
    case "F6":
      return tildeWithModifier(17, mod);
    case "F7":
      return tildeWithModifier(18, mod);
    case "F8":
      return tildeWithModifier(19, mod);
    case "F9":
      return tildeWithModifier(20, mod);
    case "F10":
      return tildeWithModifier(21, mod);
    case "F11":
      return tildeWithModifier(23, mod);
    case "F12":
      return tildeWithModifier(24, mod);
    default:
      break;
  }

  // Ctrl + key combos
  if (ctrl && !alt && key.length === 1) {
    const ch = key.toLowerCase();
    if (ch >= "a" && ch <= "z") {
      return String.fromCharCode(ch.charCodeAt(0) - 96);
    }
    if (ch === " " || ch === "@") return "\x00";
    if (ch === "[") return "\x1b";
    if (ch === "\\") return "\x1c";
    if (ch === "]") return "\x1d";
    if (ch === "^" || ch === "6") return "\x1e";
    if (ch === "_" || ch === "-") return "\x1f";
  }

  // Alt + single printable character (Meta prefix)
  if (alt && !ctrl && key.length === 1) {
    return `\x1b${key}`;
  }

  // Plain printable character (used by browser KeyboardEvent; skipped on Win32 WM_KEYDOWN so WM_CHAR handles layout & IME)
  if (!options?.onlySpecialOrCombo && !ctrl && !alt && key.length === 1) {
    return key;
  }

  return null;
}

/**
 * Encodes a mouse event into xterm SGR 1006 escape sequence (`\x1b[<Cb;Cx;CyM` / `m`).
 */
export function encodeSgrMouseEvent(evt: TerminalMouseInput): string {
  const cx = Math.max(1, Math.floor(evt.col0) + 1);
  const cy = Math.max(1, Math.floor(evt.row0) + 1);

  let cb = 0;
  if (evt.button === "wheel_up") {
    cb = 64;
  } else if (evt.button === "wheel_down") {
    cb = 65;
  } else if (evt.button === "move") {
    cb = 35; // motion with no button held
  } else {
    cb = evt.button; // 0=left, 1=middle, 2=right
    if (evt.action === "move") cb += 32;
  }

  if (evt.shift) cb += 4;
  if (evt.alt) cb += 8;
  if (evt.ctrl) cb += 16;

  const suffix = evt.action === "release" && typeof evt.button === "number" ? "m" : "M";
  return `\x1b[<${cb};${cx};${cy}${suffix}`;
}

/**
 * Formats clipboard text for safe PTY pasting, respecting terminal bracketed paste mode.
 */
export function encodePasteText(rawText: string, bracketedPaste: boolean): string {
  if (!rawText) return "";
  const normalized = rawText.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
  if (!bracketedPaste) return normalized;
  // Strip embedded bracketed-paste end marker to prevent paste injection
  const safe = normalized.replace(/\x1b\[201~/g, "");
  return `\x1b[200~${safe}\x1b[201~`;
}

export function normalizeSelection(sel: TerminalSelectionRange): TerminalSelectionRange {
  if (
    sel.start.row < sel.end.row ||
    (sel.start.row === sel.end.row && sel.start.col <= sel.end.col)
  ) {
    return {
      start: { col: sel.start.col, row: sel.start.row },
      end: { col: sel.end.col, row: sel.end.row },
    };
  }
  return {
    start: { col: sel.end.col, row: sel.end.row },
    end: { col: sel.start.col, row: sel.start.row },
  };
}

export function isCellInSelection(
  col: number,
  row: number,
  sel: TerminalSelectionRange | null | undefined,
): boolean {
  if (!sel) return false;
  const n = normalizeSelection(sel);
  if (row < n.start.row || row > n.end.row) return false;
  if (n.start.row === n.end.row) {
    return col >= n.start.col && col <= n.end.col;
  }
  if (row === n.start.row) return col >= n.start.col;
  if (row === n.end.row) return col <= n.end.col;
  return true;
}

/**
 * Extracts selected text from 0-indexed visible cell rows (handles CJK wide cells via string column widths).
 */
export function extractSelectionFromCellGrid(
  rows: Array<Array<{ char: string; width: number }>>,
  sel: TerminalSelectionRange,
): string {
  const n = normalizeSelection(sel);
  const outLines: string[] = [];
  for (let r = Math.max(0, n.start.row); r <= Math.min(rows.length - 1, n.end.row); r++) {
    const cells = rows[r];
    if (!cells) {
      outLines.push("");
      continue;
    }
    const cStart = r === n.start.row ? n.start.col : 0;
    const cEnd = r === n.end.row ? n.end.col : cells.length - 1;
    let lineText = "";
    let c = Math.max(0, cStart);
    while (c <= Math.min(cells.length - 1, cEnd)) {
      const cell = cells[c];
      if (!cell || cell.width === 0) {
        c += 1;
        continue;
      }
      lineText += cell.char || " ";
      c += Math.max(1, cell.width);
    }
    outLines.push(lineText.replace(/[ \t]+$/g, ""));
  }
  return outLines.join("\n").trimEnd();
}
