import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import koffi from "koffi";
import { PANEL_HEIGHT, PANEL_WIDTH } from "../renderer/st7305.js";
import {
  createDefaultScreenControlSettings,
  type ScreenControlEdge,
  type ScreenControlSettings,
  type ScreenControlStatusSnapshot,
} from "./types.js";

// Win32 Hotkey modifier constants
export const MOD_ALT = 0x0001;
export const MOD_CONTROL = 0x0002;
export const MOD_SHIFT = 0x0004;
export const MOD_WIN = 0x0008;
export const MOD_NOREPEAT = 0x4000;

export interface ParsedHotkeySpec {
  modifiers: number;
  vk: number;
  normalized: string;
}

const HOTKEY_VK_MAP: Record<string, { vk: number; label: string }> = {
  space: { vk: 0x20, label: "Space" },
  "`": { vk: 0xc0, label: "`" },
  backquote: { vk: 0xc0, label: "`" },
  tilde: { vk: 0xc0, label: "`" },
  tab: { vk: 0x09, label: "Tab" },
  enter: { vk: 0x0d, label: "Enter" },
  esc: { vk: 0x1b, label: "Esc" },
  escape: { vk: 0x1b, label: "Esc" },
  pause: { vk: 0x13, label: "Pause" },
  insert: { vk: 0x2d, label: "Insert" },
  home: { vk: 0x24, label: "Home" },
  end: { vk: 0x23, label: "End" },
  pageup: { vk: 0x21, label: "PageUp" },
  pagedown: { vk: 0x22, label: "PageDown" },
};

/**
 * Parses a human-readable hotkey string (e.g. "Ctrl+Alt+Space", "Alt+`", "Ctrl+Shift+R")
 * into Win32 RegisterHotKey (modifiers, vk).
 */
export function parseHotkeySpec(raw: string): ParsedHotkeySpec {
  const tokens = raw
    .split("+")
    .map((t) => t.trim())
    .filter(Boolean);
  let mods = MOD_NOREPEAT;
  const modLabels: string[] = [];
  let vk = 0x20;
  let keyLabel = "Space";

  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === "ctrl" || low === "control") {
      if ((mods & MOD_CONTROL) === 0) {
        mods |= MOD_CONTROL;
        modLabels.push("Ctrl");
      }
      continue;
    }
    if (low === "alt" || low === "option") {
      if ((mods & MOD_ALT) === 0) {
        mods |= MOD_ALT;
        modLabels.push("Alt");
      }
      continue;
    }
    if (low === "shift") {
      if ((mods & MOD_SHIFT) === 0) {
        mods |= MOD_SHIFT;
        modLabels.push("Shift");
      }
      continue;
    }
    if (low === "win" || low === "meta" || low === "super") {
      if ((mods & MOD_WIN) === 0) {
        mods |= MOD_WIN;
        modLabels.push("Win");
      }
      continue;
    }

    const mapped = HOTKEY_VK_MAP[low];
    if (mapped) {
      vk = mapped.vk;
      keyLabel = mapped.label;
      continue;
    }
    if (/^f([1-9]|1[0-2])$/i.test(low)) {
      const n = Number(low.slice(1));
      vk = 0x70 + (n - 1);
      keyLabel = `F${n}`;
      continue;
    }
    if (/^[a-z]$/i.test(low)) {
      vk = low.toUpperCase().charCodeAt(0);
      keyLabel = low.toUpperCase();
      continue;
    }
    if (/^[0-9]$/.test(low)) {
      vk = low.charCodeAt(0);
      keyLabel = low;
      continue;
    }
  }

  // Always require at least one modifier (except F1..F12) so normal typing isn't stolen globally
  const nonNoRepeat = mods & ~MOD_NOREPEAT;
  if (nonNoRepeat === 0 && (vk < 0x70 || vk > 0x7b)) {
    mods = MOD_CONTROL | MOD_ALT | MOD_NOREPEAT;
    modLabels.splice(0, modLabels.length, "Ctrl", "Alt");
  }

  return {
    modifiers: mods,
    vk,
    normalized: [...modLabels, keyLabel].join("+"),
  };
}

export interface MonitorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface EdgeSampleInput {
  x: number;
  y: number;
  monitor: MonitorRect;
  nowMs: number;
  isFullscreen: boolean;
  captured: boolean;
  settings: ScreenControlSettings;
}

export type EdgeSampleDecision =
  | { action: "none" }
  | {
      action: "enter";
      initialPointerX: number;
      initialPointerY: number;
      returnX: number;
      returnY: number;
    };

export interface PointerStepResult {
  exited: boolean;
  x: number;
  y: number;
}

/**
 * Pure, deterministic state machine for dwell-guarded monitor edge-crossing
 * and return-edge release (unit-testable without Win32 handles).
 */
export class EdgeCrossingStateMachine {
  private dwellStartMs: number | null = null;
  private cooldownUntilMs = 0;

  reset(): void {
    this.dwellStartMs = null;
  }

  armCooldown(nowMs: number, durationMs = 450): void {
    this.dwellStartMs = null;
    this.cooldownUntilMs = Math.max(this.cooldownUntilMs, nowMs + durationMs);
  }

  sample(input: EdgeSampleInput): EdgeSampleDecision {
    const { x, y, monitor, nowMs, isFullscreen, captured, settings } = input;
    if (!settings.enabled || !settings.edgeCrossingEnabled || captured) {
      this.dwellStartMs = null;
      return { action: "none" };
    }
    if (nowMs < this.cooldownUntilMs) {
      this.dwellStartMs = null;
      return { action: "none" };
    }
    if (settings.pauseInFullscreen && isFullscreen) {
      this.dwellStartMs = null;
      return { action: "none" };
    }

    const monW = Math.max(1, monitor.right - monitor.left);
    const monH = Math.max(1, monitor.bottom - monitor.top);
    const spanLo = Math.max(0, Math.min(95, settings.edgeSpanStartPct)) / 100;
    const spanHi = Math.max(spanLo + 0.05, Math.min(100, settings.edgeSpanEndPct)) / 100;

    let atEdge = false;
    let ratio = 0.5;
    let initialPointerX = Math.floor(PANEL_WIDTH / 2);
    let initialPointerY = Math.floor(PANEL_HEIGHT / 2);
    let returnX = x;
    let returnY = y;

    if (settings.edge === "bottom") {
      const rx = (x - monitor.left) / monW;
      atEdge = y >= monitor.bottom - 2 && rx >= spanLo && rx <= spanHi;
      ratio = Math.max(0, Math.min(1, (rx - spanLo) / Math.max(0.05, spanHi - spanLo)));
      initialPointerX = Math.round(ratio * (PANEL_WIDTH - 1));
      initialPointerY = 26; // just below 22px header bar
      returnX = x;
      returnY = Math.max(monitor.top + 8, monitor.bottom - 14);
    } else if (settings.edge === "right") {
      const ry = (y - monitor.top) / monH;
      atEdge = x >= monitor.right - 2 && ry >= spanLo && ry <= spanHi;
      ratio = Math.max(0, Math.min(1, (ry - spanLo) / Math.max(0.05, spanHi - spanLo)));
      initialPointerX = 6;
      initialPointerY = Math.round(24 + ratio * (PANEL_HEIGHT - 25));
      returnX = Math.max(monitor.left + 8, monitor.right - 14);
      returnY = y;
    } else if (settings.edge === "left") {
      const ry = (y - monitor.top) / monH;
      atEdge = x <= monitor.left + 1 && ry >= spanLo && ry <= spanHi;
      ratio = Math.max(0, Math.min(1, (ry - spanLo) / Math.max(0.05, spanHi - spanLo)));
      initialPointerX = PANEL_WIDTH - 8;
      initialPointerY = Math.round(24 + ratio * (PANEL_HEIGHT - 25));
      returnX = Math.min(monitor.right - 8, monitor.left + 14);
      returnY = y;
    }

    if (!atEdge) {
      this.dwellStartMs = null;
      return { action: "none" };
    }

    if (this.dwellStartMs === null) {
      this.dwellStartMs = nowMs;
    }
    const dwellTarget = Math.max(0, Math.min(2000, settings.edgeDwellMs));
    if (nowMs - this.dwellStartMs >= dwellTarget) {
      this.dwellStartMs = null;
      return {
        action: "enter",
        initialPointerX,
        initialPointerY,
        returnX,
        returnY,
      };
    }

    return { action: "none" };
  }

  /**
   * Advances virtual 400x300 pointer by raw delta (dx, dy) and detects crossing back across the return edge.
   */
  stepPointer(
    curX: number,
    curY: number,
    dx: number,
    dy: number,
    edge: ScreenControlEdge,
    sensitivity: number,
  ): PointerStepResult {
    const sens = Math.max(0.15, Math.min(2.5, sensitivity));
    const nextX = curX + dx * sens;
    const nextY = curY + dy * sens;

    if (edge === "bottom" && nextY < -6) {
      return { exited: true, x: clamp(nextX, 0, PANEL_WIDTH - 1), y: 0 };
    }
    if (edge === "right" && nextX < -6) {
      return { exited: true, x: 0, y: clamp(nextY, 0, PANEL_HEIGHT - 1) };
    }
    if (edge === "left" && nextX > PANEL_WIDTH + 5) {
      return { exited: true, x: PANEL_WIDTH - 1, y: clamp(nextY, 0, PANEL_HEIGHT - 1) };
    }

    return {
      exited: false,
      x: clamp(nextX, 0, PANEL_WIDTH - 1),
      y: clamp(nextY, 0, PANEL_HEIGHT - 1),
    };
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

// ----- Pure Win32 Clipboard Helpers (zero subprocesses!) -----

const CF_UNICODETEXT = 13;
const GMEM_MOVEABLE = 0x0002;

interface ClipboardBindings {
  OpenClipboard: (hwnd: unknown) => number;
  CloseClipboard: () => number;
  EmptyClipboard: () => number;
  GetClipboardData: (fmt: number) => unknown;
  SetClipboardData: (fmt: number, hMem: unknown) => unknown;
  GlobalAlloc: (flags: number, bytes: number) => unknown;
  GlobalLock: (hMem: unknown) => unknown;
  GlobalUnlock: (hMem: unknown) => number;
  GlobalSize: (hMem: unknown) => number;
}

let clipboardApi: ClipboardBindings | null | undefined;

function getClipboardApi(): ClipboardBindings | null {
  if (clipboardApi !== undefined) return clipboardApi;
  if (process.platform !== "win32") {
    clipboardApi = null;
    return null;
  }
  try {
    const u32 = koffi.load("user32.dll");
    const k32 = koffi.load("kernel32.dll");
    clipboardApi = {
      OpenClipboard: u32.func("int __stdcall OpenClipboard(void *hWndNewOwner)"),
      CloseClipboard: u32.func("int __stdcall CloseClipboard()"),
      EmptyClipboard: u32.func("int __stdcall EmptyClipboard()"),
      GetClipboardData: u32.func("void * __stdcall GetClipboardData(uint32 uFormat)"),
      SetClipboardData: u32.func("void * __stdcall SetClipboardData(uint32 uFormat, void *hMem)"),
      GlobalAlloc: k32.func("void * __stdcall GlobalAlloc(uint32 uFlags, size_t dwBytes)"),
      GlobalLock: k32.func("void * __stdcall GlobalLock(void *hMem)"),
      GlobalUnlock: k32.func("int __stdcall GlobalUnlock(void *hMem)"),
      GlobalSize: k32.func("size_t __stdcall GlobalSize(void *hMem)"),
    };
  } catch {
    clipboardApi = null;
  }
  return clipboardApi;
}

export function readWindowsClipboardText(): string {
  const api = getClipboardApi();
  if (!api) return "";
  if (!api.OpenClipboard(null)) return "";
  try {
    const hData = api.GetClipboardData(CF_UNICODETEXT);
    if (!hData) return "";
    const ptr = api.GlobalLock(hData);
    if (!ptr) return "";
    try {
      const sizeBytes = Math.min(api.GlobalSize(hData), 512 * 1024);
      if (sizeBytes < 2) return "";
      const raw = koffi.decode(ptr, "uint8", sizeBytes) as Uint8Array;
      const str = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf16le");
      const nul = str.indexOf("\0");
      return nul >= 0 ? str.slice(0, nul) : str;
    } finally {
      api.GlobalUnlock(hData);
    }
  } catch {
    return "";
  } finally {
    api.CloseClipboard();
  }
}

export function writeWindowsClipboardText(text: string): boolean {
  const api = getClipboardApi();
  if (!api || !text) return false;
  const wide = Buffer.from(text + "\0", "utf16le");
  if (!api.OpenClipboard(null)) return false;
  try {
    api.EmptyClipboard();
    const hMem = api.GlobalAlloc(GMEM_MOVEABLE, wide.length);
    if (!hMem) return false;
    const ptr = api.GlobalLock(hMem);
    if (!ptr) return false;
    try {
      koffi.encode(ptr, "uint8", new Uint8Array(wide.buffer, wide.byteOffset, wide.byteLength), wide.length);
    } finally {
      api.GlobalUnlock(hMem);
    }
    return Boolean(api.SetClipboardData(CF_UNICODETEXT, hMem));
  } catch {
    return false;
  } finally {
    api.CloseClipboard();
  }
}

// ----- Native Win32 Screen Control Worker -----

const SCREEN_CONTROL_WORKER_SCRIPT = `
const { parentPort, receiveMessageOnPort, workerData } = require("node:worker_threads");
const koffi = require(workerData.koffiPath);

const WM_DESTROY = 0x0002;
const WM_ACTIVATE = 0x0006;
const WM_KILLFOCUS = 0x0008;
const WM_CLOSE = 0x0010;
const WM_SETCURSOR = 0x0020;
const WM_KEYDOWN = 0x0100;
const WM_CHAR = 0x0102;
const WM_SYSKEYDOWN = 0x0104;
const WM_TIMER = 0x0113;
const WM_MOUSEMOVE = 0x0200;
const WM_LBUTTONDOWN = 0x0201;
const WM_LBUTTONUP = 0x0202;
const WM_RBUTTONDOWN = 0x0204;
const WM_RBUTTONUP = 0x0205;
const WM_MBUTTONDOWN = 0x0207;
const WM_MBUTTONUP = 0x0208;
const WM_MOUSEWHEEL = 0x020A;
const WM_HOTKEY = 0x0312;
const WM_APP_CMD = 0x8010;

const WS_POPUP = 0x80000000;
const WS_EX_TOPMOST = 0x00000008;
const WS_EX_TOOLWINDOW = 0x00000080;
const WS_EX_LAYERED = 0x00080000;
const LWA_ALPHA = 0x00000002;
const SW_HIDE = 0;
const SW_SHOW = 5;
const SWP_NOACTIVATE = 0x0010;
const HWND_TOPMOST = -1;
const MONITOR_DEFAULTTONEAREST = 2;

const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12;
const VK_LWIN = 0x5B;
const VK_RWIN = 0x5C;

const HOTKEY_ID = 0x524C;
const TIMER_EDGE_ID = 1;
const QUNS_BUSY = 2;
const QUNS_RUNNING_D3D_FULL_SCREEN = 3;

const kernel32 = koffi.load("kernel32.dll");
const user32 = koffi.load("user32.dll");
const shell32 = koffi.load("shell32.dll");

const WndProcProto = koffi.proto("intptr __stdcall SCWndProc(void *hwnd, uint32 msg, uintptr wParam, intptr lParam)");
const DefWindowProcW = user32.func("intptr __stdcall DefWindowProcW(void *hwnd, uint32 msg, uintptr wParam, intptr lParam)");
const GetModuleHandleW = kernel32.func("void * __stdcall GetModuleHandleW(str16 lpModuleName)");
const GetCurrentThreadId = kernel32.func("uint32 __stdcall GetCurrentThreadId()");

const WNDCLASSEXW = koffi.struct("SC_WNDCLASSEXW", {
  cbSize: "uint32",
  style: "uint32",
  lpfnWndProc: koffi.pointer(WndProcProto),
  cbClsExtra: "int32",
  cbWndExtra: "int32",
  hInstance: "void *",
  hIcon: "void *",
  hCursor: "void *",
  hbrBackground: "void *",
  lpszMenuName: "str16",
  lpszClassName: "str16",
  hIconSm: "void *",
});
const POINT = koffi.struct("SC_POINT", { x: "int32", y: "int32" });
const RECT = koffi.struct("SC_RECT", { left: "int32", top: "int32", right: "int32", bottom: "int32" });
const MONITORINFO = koffi.struct("SC_MONITORINFO", {
  cbSize: "uint32",
  rcMonitor: RECT,
  rcWork: RECT,
  dwFlags: "uint32",
});
const MSG = koffi.struct("SC_MSG", {
  hwnd: "void *",
  message: "uint32",
  wParam: "uintptr",
  lParam: "intptr",
  time: "uint32",
  pt: POINT,
});

const RegisterClassExW = user32.func("uint16 __stdcall RegisterClassExW(SC_WNDCLASSEXW *lpwcx)");
const UnregisterClassW = user32.func("int __stdcall UnregisterClassW(str16 lpClassName, void *hInstance)");
const CreateWindowExW = user32.func("void * __stdcall CreateWindowExW(uint32 dwExStyle, str16 lpClassName, str16 lpWindowName, uint32 dwStyle, int32 X, int32 Y, int32 nWidth, int32 nHeight, void *hWndParent, void *hMenu, void *hInstance, void *lpParam)");
const DestroyWindow = user32.func("int __stdcall DestroyWindow(void *hWnd)");
const GetMessageW = user32.func("int __stdcall GetMessageW(_Out_ SC_MSG *lpMsg, void *hWnd, uint32 wMsgFilterMin, uint32 wMsgFilterMax)");
const TranslateMessage = user32.func("int __stdcall TranslateMessage(SC_MSG *lpMsg)");
const DispatchMessageW = user32.func("intptr __stdcall DispatchMessageW(SC_MSG *lpMsg)");
const PostQuitMessage = user32.func("void __stdcall PostQuitMessage(int32 nExitCode)");
const PostMessageW = user32.func("int __stdcall PostMessageW(void *hWnd, uint32 Msg, uintptr wParam, intptr lParam)");
const SetLayeredWindowAttributes = user32.func("int __stdcall SetLayeredWindowAttributes(void *hwnd, uint32 crKey, uint8 bAlpha, uint32 dwFlags)");
const ShowWindow = user32.func("int __stdcall ShowWindow(void *hWnd, int nCmdShow)");
const SetWindowPos = user32.func("int __stdcall SetWindowPos(void *hWnd, intptr hWndInsertAfter, int X, int Y, int cx, int cy, uint32 uFlags)");
const SetForegroundWindow = user32.func("int __stdcall SetForegroundWindow(void *hWnd)");
const GetForegroundWindow = user32.func("void * __stdcall GetForegroundWindow()");
const GetWindowThreadProcessId = user32.func("uint32 __stdcall GetWindowThreadProcessId(void *hWnd, _Out_ uint32 *lpdwProcessId)");
const AttachThreadInput = user32.func("int __stdcall AttachThreadInput(uint32 idAttach, uint32 idAttachTo, int fAttach)");
const SetFocus = user32.func("void * __stdcall SetFocus(void *hWnd)");
const SetCapture = user32.func("void * __stdcall SetCapture(void *hWnd)");
const ReleaseCapture = user32.func("int __stdcall ReleaseCapture()");
const ClipCursor = user32.func("int __stdcall ClipCursor(SC_RECT *lpRect)");
const SetCursor = user32.func("void * __stdcall SetCursor(void *hCursor)");
const GetCursorPos = user32.func("int __stdcall GetCursorPos(_Out_ SC_POINT *lpPoint)");
const SetCursorPos = user32.func("int __stdcall SetCursorPos(int X, int Y)");
const GetKeyState = user32.func("int16 __stdcall GetKeyState(int nVirtKey)");
const RegisterHotKey = user32.func("int __stdcall RegisterHotKey(void *hWnd, int id, uint32 fsModifiers, uint32 vk)");
const UnregisterHotKey = user32.func("int __stdcall UnregisterHotKey(void *hWnd, int id)");
const SetTimer = user32.func("uintptr __stdcall SetTimer(void *hWnd, uintptr nIDEvent, uint32 uElapse, void *lpTimerFunc)");
const KillTimer = user32.func("int __stdcall KillTimer(void *hWnd, uintptr uIDEvent)");
const MonitorFromPoint = user32.func("void * __stdcall MonitorFromPoint(SC_POINT pt, uint32 dwFlags)");
const GetMonitorInfoW = user32.func("int __stdcall GetMonitorInfoW(void *hMonitor, _Inout_ SC_MONITORINFO *lpmi)");
let SHQueryUserNotificationState = null;
try {
  SHQueryUserNotificationState = shell32.func("int32 __stdcall SHQueryUserNotificationState(_Out_ uint32 *pquns)");
} catch {}

let hwndRef = null;
let captured = false;
let anchorX = 300;
let anchorY = 300;
let returnPosX = 300;
let returnPosY = 300;
let hotkeyRegistered = false;
let edgePollActive = false;
let highSurrogate = 0;
let prevFgHwnd = null;

function getModifiers() {
  return {
    ctrl: (GetKeyState(VK_CONTROL) & 0x8000) !== 0,
    alt: (GetKeyState(VK_MENU) & 0x8000) !== 0,
    shift: (GetKeyState(VK_SHIFT) & 0x8000) !== 0,
  };
}

function isFullscreenApp() {
  if (!SHQueryUserNotificationState) return false;
  const out = [0];
  try {
    const hr = SHQueryUserNotificationState(out);
    if (hr === 0) {
      return out[0] === QUNS_RUNNING_D3D_FULL_SCREEN || out[0] === QUNS_BUSY;
    }
  } catch {}
  return false;
}

function getCurrentMonitorRect(pt) {
  const hMon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
  const mi = {
    cbSize: koffi.sizeof(MONITORINFO),
    rcMonitor: { left: 0, top: 0, right: 1920, bottom: 1080 },
    rcWork: { left: 0, top: 0, right: 1920, bottom: 1040 },
    dwFlags: 0,
  };
  if (hMon && GetMonitorInfoW(hMon, mi)) {
    return mi.rcMonitor;
  }
  return mi.rcMonitor;
}

function forceForeground(hwnd) {
  const fg = GetForegroundWindow();
  prevFgHwnd = fg;
  if (!fg) {
    SetForegroundWindow(hwnd);
    SetFocus(hwnd);
    return;
  }
  const pidOut = [0];
  const fgTid = GetWindowThreadProcessId(fg, pidOut);
  const myTid = GetCurrentThreadId();
  if (fgTid && fgTid !== myTid) {
    AttachThreadInput(myTid, fgTid, 1);
    SetForegroundWindow(hwnd);
    SetFocus(hwnd);
    AttachThreadInput(myTid, fgTid, 0);
  } else {
    SetForegroundWindow(hwnd);
    SetFocus(hwnd);
  }
}

function enterCapture(hwnd, retX, retY) {
  if (captured || !hwnd) return;
  const pt = { x: 0, y: 0 };
  GetCursorPos(pt);
  const mon = getCurrentMonitorRect(pt);
  returnPosX = typeof retX === "number" ? Math.round(retX) : pt.x;
  returnPosY = typeof retY === "number" ? Math.round(retY) : pt.y;
  anchorX = Math.round((mon.left + mon.right) / 2);
  anchorY = Math.round((mon.top + mon.bottom) / 2);

  const boxHalf = 60;
  SetWindowPos(hwnd, HWND_TOPMOST, anchorX - boxHalf, anchorY - boxHalf, boxHalf * 2, boxHalf * 2, 0);
  ShowWindow(hwnd, SW_SHOW);
  forceForeground(hwnd);
  SetCapture(hwnd);
  ClipCursor({
    left: anchorX - boxHalf + 8,
    top: anchorY - boxHalf + 8,
    right: anchorX + boxHalf - 8,
    bottom: anchorY + boxHalf - 8,
  });
  SetCursorPos(anchorX, anchorY);
  SetCursor(null);
  captured = true;
  highSurrogate = 0;
  parentPort.postMessage({ type: "captured_state", captured: true });
}

function exitCapture(hwnd, reason, restoreCursor) {
  if (!captured) return;
  captured = false;
  highSurrogate = 0;
  try { ClipCursor(null); } catch {}
  try { ReleaseCapture(); } catch {}
  if (hwnd) {
    ShowWindow(hwnd, SW_HIDE);
  }
  if (restoreCursor) {
    SetCursorPos(returnPosX, returnPosY);
  }
  if (prevFgHwnd && reason !== "focus_lost") {
    try { SetForegroundWindow(prevFgHwnd); } catch {}
  }
  prevFgHwnd = null;
  parentPort.postMessage({ type: "captured_state", captured: false, reason });
}

function applyConfig(hwnd, cfg) {
  if (!hwnd) return;
  if (hotkeyRegistered) {
    UnregisterHotKey(hwnd, HOTKEY_ID);
    hotkeyRegistered = false;
  }
  if (cfg.enabled && cfg.hotkeyVk > 0) {
    hotkeyRegistered = RegisterHotKey(hwnd, HOTKEY_ID, cfg.hotkeyModifiers, cfg.hotkeyVk) !== 0;
  }
  const wantPoll = Boolean(cfg.enabled && cfg.edgeCrossingEnabled);
  if (wantPoll && !edgePollActive) {
    SetTimer(hwnd, TIMER_EDGE_ID, 35, null);
    edgePollActive = true;
  } else if (!wantPoll && edgePollActive) {
    KillTimer(hwnd, TIMER_EDGE_ID);
    edgePollActive = false;
  }
  if (!cfg.enabled && captured) {
    exitCapture(hwnd, "disabled", true);
  }
  parentPort.postMessage({ type: "config_applied", hotkeyRegistered });
}

function drainCommands(hwnd) {
  let item;
  while ((item = receiveMessageOnPort(parentPort)) !== undefined) {
    const cmd = item && item.message;
    if (!cmd || typeof cmd !== "object") continue;
    if (cmd.type === "config") {
      applyConfig(hwnd, cmd);
    } else if (cmd.type === "enter") {
      enterCapture(hwnd, cmd.returnX, cmd.returnY);
    } else if (cmd.type === "exit") {
      exitCapture(hwnd, cmd.reason || "requested", cmd.restoreCursor !== false);
    } else if (cmd.type === "shutdown") {
      exitCapture(hwnd, "shutdown", false);
      PostMessageW(hwnd, WM_CLOSE, 0, 0);
    }
  }
}

const wndProc = koffi.register((hwnd, msg, wParam, lParam) => {
  if (msg === WM_APP_CMD) {
    drainCommands(hwnd);
    return 0;
  }

  if (msg === WM_HOTKEY && Number(wParam) === HOTKEY_ID) {
    if (captured) {
      exitCapture(hwnd, "hotkey", true);
    } else {
      parentPort.postMessage({ type: "hotkey_enter" });
    }
    return 0;
  }

  if (msg === WM_TIMER && Number(wParam) === TIMER_EDGE_ID) {
    if (!captured) {
      const pt = { x: 0, y: 0 };
      if (GetCursorPos(pt)) {
        const mon = getCurrentMonitorRect(pt);
        parentPort.postMessage({
          type: "edge_sample",
          x: pt.x,
          y: pt.y,
          monitor: mon,
          isFullscreen: isFullscreenApp(),
          nowMs: Date.now(),
        });
      }
    }
    return 0;
  }

  if (msg === WM_SETCURSOR && captured) {
    SetCursor(null);
    return 1;
  }

  if (msg === WM_ACTIVATE && (Number(wParam) & 0xFFFF) === 0) {
    if (captured) exitCapture(hwnd, "focus_lost", false);
    return 0;
  }

  if (msg === WM_KILLFOCUS) {
    if (captured) exitCapture(hwnd, "focus_lost", false);
    return 0;
  }

  if (captured && (msg === WM_KEYDOWN || msg === WM_SYSKEYDOWN)) {
    const vk = Number(wParam) & 0xFFFF;
    if (vk === VK_LWIN || vk === VK_RWIN) {
      exitCapture(hwnd, "win_key", true);
      return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
    const mods = getModifiers();
    parentPort.postMessage({ type: "key_down", vk, ctrl: mods.ctrl, alt: mods.alt, shift: mods.shift });
    return 0;
  }

  if (captured && msg === WM_CHAR) {
    const code = Number(wParam) & 0xFFFF;
    if (code >= 0xD800 && code <= 0xDBFF) {
      highSurrogate = code;
      return 0;
    }
    if (code >= 0xDC00 && code <= 0xDFFF && highSurrogate) {
      const text = String.fromCharCode(highSurrogate, code);
      highSurrogate = 0;
      parentPort.postMessage({ type: "char_input", text });
      return 0;
    }
    highSurrogate = 0;
    // Skip ASCII control chars (< 0x20 or 0x7F) since WM_KEYDOWN handles Enter/Tab/Backspace/Esc/Ctrl combos
    if (code >= 0x20 && code !== 0x7F) {
      parentPort.postMessage({ type: "char_input", text: String.fromCharCode(code) });
    }
    return 0;
  }

  if (captured && msg === WM_MOUSEMOVE) {
    const pt = { x: 0, y: 0 };
    if (GetCursorPos(pt)) {
      const dx = pt.x - anchorX;
      const dy = pt.y - anchorY;
      if (dx !== 0 || dy !== 0) {
        SetCursorPos(anchorX, anchorY);
        const mods = getModifiers();
        parentPort.postMessage({ type: "mouse_delta", dx, dy, ctrl: mods.ctrl, alt: mods.alt, shift: mods.shift });
      }
    }
    return 0;
  }

  if (captured && (msg === WM_LBUTTONDOWN || msg === WM_LBUTTONUP || msg === WM_RBUTTONDOWN || msg === WM_RBUTTONUP || msg === WM_MBUTTONDOWN || msg === WM_MBUTTONUP)) {
    const button = (msg === WM_LBUTTONDOWN || msg === WM_LBUTTONUP) ? 0 : (msg === WM_MBUTTONDOWN || msg === WM_MBUTTONUP) ? 1 : 2;
    const action = (msg === WM_LBUTTONDOWN || msg === WM_RBUTTONDOWN || msg === WM_MBUTTONDOWN) ? "press" : "release";
    const mods = getModifiers();
    parentPort.postMessage({ type: "mouse_button", button, action, ctrl: mods.ctrl, alt: mods.alt, shift: mods.shift });
    return 0;
  }

  if (captured && msg === WM_MOUSEWHEEL) {
    const rawDelta = (Number(wParam) >>> 16) & 0xFFFF;
    const signedDelta = rawDelta >= 0x8000 ? rawDelta - 0x10000 : rawDelta;
    const mods = getModifiers();
    parentPort.postMessage({ type: "mouse_wheel", delta: signedDelta, ctrl: mods.ctrl, alt: mods.alt, shift: mods.shift });
    return 0;
  }

  if (msg === WM_CLOSE) {
    exitCapture(hwnd, "close", false);
    if (hotkeyRegistered) { UnregisterHotKey(hwnd, HOTKEY_ID); hotkeyRegistered = false; }
    if (edgePollActive) { KillTimer(hwnd, TIMER_EDGE_ID); edgePollActive = false; }
    DestroyWindow(hwnd);
    return 0;
  }

  if (msg === WM_DESTROY) {
    PostQuitMessage(0);
    return 0;
  }

  return DefWindowProcW(hwnd, msg, wParam, lParam);
}, koffi.pointer(WndProcProto));

const hInstance = GetModuleHandleW(null);
const className = workerData.className;
const atom = RegisterClassExW({
  cbSize: koffi.sizeof(WNDCLASSEXW),
  style: 0,
  lpfnWndProc: wndProc,
  cbClsExtra: 0,
  cbWndExtra: 0,
  hInstance,
  hIcon: null,
  hCursor: null,
  hbrBackground: null,
  lpszMenuName: null,
  lpszClassName: className,
  hIconSm: null,
});

const hwnd = atom
  ? CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_LAYERED, className, "rlcd-deck-screen-control", WS_POPUP, 0, 0, 120, 120, null, null, hInstance, null)
  : null;

if (!hwnd) {
  parentPort.postMessage({ type: "ready", ok: false, error: "CreateWindowExW failed" });
  koffi.unregister(wndProc);
  process.exit(0);
}

SetLayeredWindowAttributes(hwnd, 0, 1, LWA_ALPHA);
hwndRef = hwnd;
applyConfig(hwnd, workerData.initialConfig);
const hwndAddress = BigInt(koffi.address(hwnd));
parentPort.postMessage({ type: "ready", ok: true, hwndBigInt: hwndAddress.toString(), hotkeyRegistered });

const msgBuf = { hwnd: null, message: 0, wParam: 0, lParam: 0, time: 0, pt: { x: 0, y: 0 } };
while (GetMessageW(msgBuf, null, 0, 0) > 0) {
  TranslateMessage(msgBuf);
  DispatchMessageW(msgBuf);
}

UnregisterClassW(className, hInstance);
koffi.unregister(wndProc);
`;

const WM_CLOSE_HOST = 0x0010;
const WM_APP_CMD_HOST = 0x8010;

interface HostPostMessageApi {
  PostMessageW: (hwnd: bigint, msg: number, wParam: number, lParam: number) => number;
}

let hostPostApi: HostPostMessageApi | null | undefined;

function getHostPostApi(): HostPostMessageApi | null {
  if (hostPostApi !== undefined) return hostPostApi;
  if (process.platform !== "win32") {
    hostPostApi = null;
    return null;
  }
  try {
    const u32 = koffi.load("user32.dll");
    hostPostApi = {
      PostMessageW: u32.func(
        "int __stdcall PostMessageW(uintptr hWnd, uint32 Msg, uintptr wParam, intptr lParam)",
      ),
    };
  } catch {
    hostPostApi = null;
  }
  return hostPostApi;
}

export interface ScreenControlKeyEvent {
  vk: number;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export interface ScreenControlMouseButtonEvent {
  button: 0 | 1 | 2;
  action: "press" | "release";
  x: number;
  y: number;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export interface ScreenControlMouseMoveEvent {
  x: number;
  y: number;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export interface ScreenControlWheelEvent {
  delta: number;
  x: number;
  y: number;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

/**
 * Native Windows secondary-screen mouse/keyboard/IME controller for the 400x300 RLCD terminal.
 * Runs a lightweight Win32 worker thread (zero child processes, zero virtual display drivers).
 */
export class RlcdScreenControlManager extends EventEmitter {
  private settings: ScreenControlSettings;
  private worker: Worker | null = null;
  private hwndAddr = 0n;
  private readonly edgeFsm = new EdgeCrossingStateMachine();
  private started = false;
  private captured = false;
  private enterPending = false;
  private pendingEnterOrigin: "hotkey" | "edge" | "web" = "hotkey";
  private hotkeyRegistered = false;
  private pointerX = Math.floor(PANEL_WIDTH / 2);
  private pointerY = Math.floor(PANEL_HEIGHT / 2);
  private lastError?: string;
  private canEnterGuard:
    | ((origin: "hotkey" | "edge" | "web") => { allowed: boolean; reason?: string })
    | null = null;

  constructor(initial?: Partial<ScreenControlSettings>) {
    super();
    this.settings = this.sanitizeSettings({
      ...createDefaultScreenControlSettings(),
      ...(initial ?? {}),
    });
  }

  setCanEnterGuard(
    guard: ((origin: "hotkey" | "edge" | "web") => { allowed: boolean; reason?: string }) | null,
  ): void {
    this.canEnterGuard = guard;
  }

  private sanitizeSettings(raw: ScreenControlSettings): ScreenControlSettings {
    const parsed = parseHotkeySpec(raw.hotkey || "Ctrl+Alt+Space");
    const edge: ScreenControlEdge =
      raw.edge === "right" || raw.edge === "left" ? raw.edge : "bottom";
    const spanStart = clamp(Math.round(raw.edgeSpanStartPct ?? 20), 0, 90);
    const spanEnd = clamp(Math.round(raw.edgeSpanEndPct ?? 80), spanStart + 10, 100);
    return {
      enabled: raw.enabled !== false,
      hotkey: parsed.normalized,
      edgeCrossingEnabled: raw.edgeCrossingEnabled !== false,
      edge,
      edgeDwellMs: clamp(Math.round(raw.edgeDwellMs ?? 180), 0, 2000),
      edgeSpanStartPct: spanStart,
      edgeSpanEndPct: spanEnd,
      pointerSensitivity: Number(clamp(Number(raw.pointerSensitivity ?? 0.55), 0.15, 2.5).toFixed(2)),
      pauseInFullscreen: raw.pauseInFullscreen !== false,
    };
  }

  getSettings(): ScreenControlSettings {
    return structuredClone(this.settings);
  }

  getStatus(): ScreenControlStatusSnapshot {
    return {
      supported: process.platform === "win32",
      active: this.started && this.worker !== null,
      captured: this.captured,
      hotkeyRegistered: this.hotkeyRegistered,
      hotkey: this.settings.hotkey,
      pointerX: Math.round(this.pointerX),
      pointerY: Math.round(this.pointerY),
      lastError: this.lastError,
    };
  }

  updateSettings(patch: Partial<ScreenControlSettings>): ScreenControlSettings {
    this.settings = this.sanitizeSettings({ ...this.settings, ...patch });
    this.edgeFsm.reset();
    this.pushConfigToWorker();
    this.emit("status_changed", this.getStatus());
    return this.getSettings();
  }

  private buildWorkerConfig() {
    const parsed = parseHotkeySpec(this.settings.hotkey);
    return {
      type: "config",
      enabled: this.settings.enabled,
      hotkeyModifiers: parsed.modifiers,
      hotkeyVk: parsed.vk,
      edgeCrossingEnabled: this.settings.edgeCrossingEnabled,
    };
  }

  private postWorkerCommand(cmd: Record<string, unknown>): void {
    if (!this.worker) return;
    this.worker.postMessage(cmd);
    if (this.hwndAddr !== 0n) {
      getHostPostApi()?.PostMessageW(this.hwndAddr, WM_APP_CMD_HOST, 0, 0);
    }
  }

  private pushConfigToWorker(): void {
    this.postWorkerCommand(this.buildWorkerConfig());
  }

  async start(): Promise<ScreenControlStatusSnapshot> {
    if (this.started) return this.getStatus();
    this.started = true;
    if (process.platform !== "win32") {
      return this.getStatus();
    }

    const req = createRequire(import.meta.url);
    const koffiPath = req.resolve("koffi");
    const className = `RlcdScreenCtrl_${process.pid}_${Math.floor(Math.random() * 1e6)}`;

    await new Promise<void>((resolve) => {
      const worker = new Worker(SCREEN_CONTROL_WORKER_SCRIPT, {
        eval: true,
        workerData: {
          koffiPath,
          className,
          initialConfig: this.buildWorkerConfig(),
        },
      });
      this.worker = worker;

      const timer = setTimeout(() => resolve(), 3000);
      timer.unref?.();

      worker.on("message", (msg: Record<string, unknown>) => {
        const type = String(msg["type"] ?? "");
        if (type === "ready") {
          clearTimeout(timer);
          this.hotkeyRegistered = msg["hotkeyRegistered"] === true;
          try {
            this.hwndAddr = BigInt(String(msg["hwndBigInt"] ?? "0"));
          } catch {
            this.hwndAddr = 0n;
          }
          if (msg["ok"] !== true) {
            this.lastError = String(msg["error"] ?? "Win32 初始化失败");
          }
          resolve();
          return;
        }
        this.handleWorkerMessage(msg);
      });

      worker.on("error", (err: unknown) => {
        clearTimeout(timer);
        this.lastError = err instanceof Error ? err.message : String(err);
        resolve();
      });
    });

    this.emit("status_changed", this.getStatus());
    return this.getStatus();
  }

  private handleWorkerMessage(msg: Record<string, unknown>): void {
    const type = String(msg["type"] ?? "");
    if (type === "config_applied") {
      this.hotkeyRegistered = msg["hotkeyRegistered"] === true;
      this.emit("status_changed", this.getStatus());
      return;
    }

    if (type === "hotkey_enter") {
      if (!this.settings.enabled) return;
      this.enterCapture("hotkey");
      return;
    }

    if (type === "edge_sample") {
      if (this.canEnterGuard && !this.canEnterGuard("edge").allowed) {
        this.edgeFsm.reset();
        return;
      }
      const decision = this.edgeFsm.sample({
        x: Number(msg["x"] ?? 0),
        y: Number(msg["y"] ?? 0),
        monitor: (msg["monitor"] as MonitorRect) ?? { left: 0, top: 0, right: 1920, bottom: 1080 },
        nowMs: Number(msg["nowMs"] ?? Date.now()),
        isFullscreen: msg["isFullscreen"] === true,
        captured: this.captured || this.enterPending,
        settings: this.settings,
      });
      if (decision.action === "enter") {
        const prevX = this.pointerX;
        const prevY = this.pointerY;
        this.pointerX = decision.initialPointerX;
        this.pointerY = decision.initialPointerY;
        if (!this.enterCapture("edge", decision.returnX, decision.returnY)) {
          this.pointerX = prevX;
          this.pointerY = prevY;
        }
      }
      return;
    }

    if (type === "captured_state") {
      const next = msg["captured"] === true;
      const reason = typeof msg["reason"] === "string" ? msg["reason"] : "";
      if (next) {
        // Reject stale or disallowed capture confirmation (e.g. cancelled before worker confirmed)
        const guardRes = this.canEnterGuard
          ? this.canEnterGuard(this.pendingEnterOrigin)
          : { allowed: true };
        if ((!this.enterPending && !this.captured) || !guardRes.allowed) {
          this.enterPending = false;
          this.captured = false;
          this.edgeFsm.armCooldown(Date.now(), 450);
          this.postWorkerCommand({
            type: "exit",
            reason: guardRes.reason ?? "enter_cancelled",
            restoreCursor: true,
          });
          return;
        }
        this.enterPending = false;
      } else {
        this.enterPending = false;
        if (this.captured) {
          this.edgeFsm.armCooldown(Date.now(), 450);
        }
      }
      if (next === this.captured) {
        return;
      }
      this.captured = next;
      this.emit("capture_changed", {
        captured: this.captured,
        reason,
        pointerX: Math.round(this.pointerX),
        pointerY: Math.round(this.pointerY),
      });
      this.emit("status_changed", this.getStatus());
      return;
    }

    if (type === "key_down") {
      if (!this.captured) return;
      const ev: ScreenControlKeyEvent = {
        vk: Number(msg["vk"] ?? 0),
        ctrl: msg["ctrl"] === true,
        alt: msg["alt"] === true,
        shift: msg["shift"] === true,
      };
      this.emit("key_down", ev);
      return;
    }

    if (type === "char_input") {
      if (!this.captured) return;
      const text = typeof msg["text"] === "string" ? msg["text"] : "";
      if (text) this.emit("char_input", text);
      return;
    }

    if (type === "mouse_delta") {
      if (!this.captured) return;
      const dx = Number(msg["dx"] ?? 0);
      const dy = Number(msg["dy"] ?? 0);
      const step = this.edgeFsm.stepPointer(
        this.pointerX,
        this.pointerY,
        dx,
        dy,
        this.settings.edge,
        this.settings.pointerSensitivity,
      );
      this.pointerX = step.x;
      this.pointerY = step.y;
      if (step.exited) {
        this.exitCapture("return_edge", true);
        return;
      }
      const ev: ScreenControlMouseMoveEvent = {
        x: Math.round(this.pointerX),
        y: Math.round(this.pointerY),
        ctrl: msg["ctrl"] === true,
        alt: msg["alt"] === true,
        shift: msg["shift"] === true,
      };
      this.emit("mouse_move", ev);
      return;
    }

    if (type === "mouse_button") {
      if (!this.captured) return;
      const b = Number(msg["button"] ?? 0);
      const button: 0 | 1 | 2 = b === 1 ? 1 : b === 2 ? 2 : 0;
      const action: "press" | "release" = msg["action"] === "release" ? "release" : "press";
      const ev: ScreenControlMouseButtonEvent = {
        button,
        action,
        x: Math.round(this.pointerX),
        y: Math.round(this.pointerY),
        ctrl: msg["ctrl"] === true,
        alt: msg["alt"] === true,
        shift: msg["shift"] === true,
      };
      this.emit("mouse_button", ev);
      return;
    }

    if (type === "mouse_wheel") {
      if (!this.captured) return;
      const ev: ScreenControlWheelEvent = {
        delta: Number(msg["delta"] ?? 0),
        x: Math.round(this.pointerX),
        y: Math.round(this.pointerY),
        ctrl: msg["ctrl"] === true,
        alt: msg["alt"] === true,
        shift: msg["shift"] === true,
      };
      this.emit("mouse_wheel", ev);
    }
  }

  enterCapture(origin: "hotkey" | "edge" | "web" = "hotkey", returnX?: number, returnY?: number): boolean {
    if (!this.worker || !this.settings.enabled) return false;
    if (this.captured || this.enterPending) return true;
    if (this.canEnterGuard) {
      const verdict = this.canEnterGuard(origin);
      if (!verdict.allowed) {
        this.enterPending = false;
        return false;
      }
    }
    const beforeEvt = { origin, cancel: false };
    this.emit("before_enter", beforeEvt);
    if (beforeEvt.cancel) {
      this.enterPending = false;
      return false;
    }
    this.pendingEnterOrigin = origin;
    this.enterPending = true;
    this.postWorkerCommand({ type: "enter", returnX, returnY });
    return true;
  }

  exitCapture(reason = "manual", restoreCursor = true): void {
    this.edgeFsm.armCooldown(Date.now(), 450);
    const wasCaptured = this.captured;
    const wasPending = this.enterPending;
    this.enterPending = false;
    this.captured = false;
    if (this.worker && (wasCaptured || wasPending)) {
      this.postWorkerCommand({ type: "exit", reason, restoreCursor });
    }
    if (wasCaptured) {
      this.emit("capture_changed", {
        captured: false,
        reason,
        pointerX: Math.round(this.pointerX),
        pointerY: Math.round(this.pointerY),
      });
      this.emit("status_changed", this.getStatus());
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    const w = this.worker;
    const hwnd = this.hwndAddr;
    this.worker = null;
    this.hwndAddr = 0n;
    this.captured = false;
    this.enterPending = false;
    this.hotkeyRegistered = false;
    if (hwnd !== 0n) {
      getHostPostApi()?.PostMessageW(hwnd, WM_CLOSE_HOST, 0, 0);
    }
    if (w) {
      await Promise.race([
        new Promise<void>((resolve) => w.once("exit", () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 1200)),
      ]);
      await w.terminate().catch(() => {});
    }
  }
}
