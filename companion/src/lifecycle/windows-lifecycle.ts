import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import koffi from "koffi";
import { DECK_ICON_PATH } from "../renderer/mark.js";

export const WM_CLOSE = 0x0010;
export const WM_QUERYENDSESSION = 0x0011;
export const WM_ENDSESSION = 0x0016;
export const WM_COMMAND = 0x0111;
export const WM_POWERBROADCAST = 0x0218;
export const WM_APP_TRAY = 0x8001;
export const WM_APP_TRAY_UPDATE = 0x8002;
export const PBT_APMSUSPEND = 0x0004;
export const PBT_APMRESUMESUSPEND = 0x0007;
export const PBT_APMRESUMEAUTOMATIC = 0x0012;

export const TRAY_CMD_OPEN = 1001;
export const TRAY_CMD_MUTE = 1002;
export const TRAY_CMD_EXIT = 1003;
export const TRAY_CMD_RESTART = 1004;

export type LifecycleEvent =
  | { type: "query_end_session"; lParam: number; ts: number }
  | { type: "end_session_confirmed"; lParam: number; ts: number }
  | { type: "end_session_cancelled"; lParam: number; ts: number }
  | { type: "power_suspend"; ts: number }
  | { type: "power_resume"; reason: "automatic" | "suspend"; ts: number }
  | { type: "console_ctrl"; signal: string; ts: number }
  | { type: "tray_open_console"; ts: number }
  | { type: "tray_toggle_mute"; ts: number }
  | { type: "tray_restart"; ts: number }
  | { type: "tray_exit"; ts: number };

export interface TrayDisplayState {
  muted: boolean;
  transportLabel: string; // e.g. "USB 已连接" / "Wi-Fi WSS" / "离线"
}

const WORKER_SCRIPT = `
const { parentPort, workerData, receiveMessageOnPort } = require("node:worker_threads");
const koffi = require(workerData.koffiPath);

const WM_DESTROY = 0x0002;
const WM_CLOSE = 0x0010;
const WM_QUERYENDSESSION = 0x0011;
const WM_ENDSESSION = 0x0016;
const WM_COMMAND = 0x0111;
const WM_POWERBROADCAST = 0x0218;
const WM_LBUTTONUP = 0x0202;
const WM_LBUTTONDBLCLK = 0x0203;
const WM_RBUTTONUP = 0x0205;
const WM_CONTEXTMENU = 0x007B;
const WM_APP_TRAY = 0x8001;
const WM_APP_TRAY_UPDATE = 0x8002;

const PBT_APMSUSPEND = 0x0004;
const PBT_APMRESUMESUSPEND = 0x0007;
const PBT_APMRESUMEAUTOMATIC = 0x0012;

const NIM_ADD = 0x00000000;
const NIM_MODIFY = 0x00000001;
const NIM_DELETE = 0x00000002;
const NIF_MESSAGE = 0x00000001;
const NIF_ICON = 0x00000002;
const NIF_TIP = 0x00000004;

const MF_STRING = 0x00000000;
const MF_GRAYED = 0x00000001;
const MF_CHECKED = 0x00000008;
const MF_SEPARATOR = 0x00000800;
const TPM_RIGHTALIGN = 0x0008;
const TPM_BOTTOMALIGN = 0x0020;
const TPM_RETURNCMD = 0x0100;

const TRAY_CMD_OPEN = ${TRAY_CMD_OPEN};
const TRAY_CMD_MUTE = ${TRAY_CMD_MUTE};
const TRAY_CMD_EXIT = ${TRAY_CMD_EXIT};
const TRAY_CMD_RESTART = ${TRAY_CMD_RESTART};

const kernel32 = koffi.load("kernel32.dll");
const user32 = koffi.load("user32.dll");
const shell32 = koffi.load("shell32.dll");

const WndProcProto = koffi.proto("intptr __stdcall WndProc(void *hwnd, uint32 msg, uintptr wParam, intptr lParam)");
const DefWindowProcW = user32.func("intptr __stdcall DefWindowProcW(void *hwnd, uint32 msg, uintptr wParam, intptr lParam)");
const GetModuleHandleW = kernel32.func("void * __stdcall GetModuleHandleW(str16 lpModuleName)");
const WNDCLASSEXW = koffi.struct("RLCD_WNDCLASSEXW", {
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
const POINT = koffi.struct("RLCD_POINT", { x: "int32", y: "int32" });
const MSG = koffi.struct("RLCD_MSG", {
  hwnd: "void *",
  message: "uint32",
  wParam: "uintptr",
  lParam: "intptr",
  time: "uint32",
  pt: POINT,
});

const RegisterClassExW = user32.func("uint16 __stdcall RegisterClassExW(RLCD_WNDCLASSEXW *lpwcx)");
const UnregisterClassW = user32.func("int __stdcall UnregisterClassW(str16 lpClassName, void *hInstance)");
const CreateWindowExW = user32.func("void * __stdcall CreateWindowExW(uint32 dwExStyle, str16 lpClassName, str16 lpWindowName, uint32 dwStyle, int32 X, int32 Y, int32 nWidth, int32 nHeight, void *hWndParent, void *hMenu, void *hInstance, void *lpParam)");
const DestroyWindow = user32.func("int __stdcall DestroyWindow(void *hWnd)");
const GetMessageW = user32.func("int __stdcall GetMessageW(_Out_ RLCD_MSG *lpMsg, void *hWnd, uint32 wMsgFilterMin, uint32 wMsgFilterMax)");
const TranslateMessage = user32.func("int __stdcall TranslateMessage(RLCD_MSG *lpMsg)");
const DispatchMessageW = user32.func("intptr __stdcall DispatchMessageW(RLCD_MSG *lpMsg)");
const PostQuitMessage = user32.func("void __stdcall PostQuitMessage(int32 nExitCode)");
const LoadIconW = user32.func("void * __stdcall LoadIconW(void *hInstance, uintptr lpIconName)");
const LoadImageW = user32.func("void * __stdcall LoadImageW(void *hInst, str16 name, uint32 type, int cx, int cy, uint32 flags)");
const GetSystemMetrics = user32.func("int __stdcall GetSystemMetrics(int index)");
const DestroyIcon = user32.func("int __stdcall DestroyIcon(void *icon)");
const CreatePopupMenu = user32.func("void * __stdcall CreatePopupMenu()");
const AppendMenuW = user32.func("int __stdcall AppendMenuW(void *hMenu, uint32 uFlags, uintptr uIDNewItem, str16 lpNewItem)");
const DestroyMenu = user32.func("int __stdcall DestroyMenu(void *hMenu)");
const TrackPopupMenuEx = user32.func("int __stdcall TrackPopupMenuEx(void *hMenu, uint32 uFlags, int32 x, int32 y, void *hWnd, void *lptpm)");
const GetCursorPos = user32.func("int __stdcall GetCursorPos(_Out_ RLCD_POINT *lpPoint)");
const SetForegroundWindow = user32.func("int __stdcall SetForegroundWindow(void *hWnd)");
const Shell_NotifyIconW = shell32.func("int __stdcall Shell_NotifyIconW(uint32 dwMessage, uint8 *lpData)");

let trayAdded = false;
let trayMuted = false;
let trayLabel = "离线";
let hIcon = null;

function buildNidBuffer(hwnd, iconPtr, tipText) {
  // Windows x64 NOTIFYICONDATAW (V2/V3 size = 976 bytes, offset of hWnd=8, uID=16, uFlags=20, uCallbackMessage=24, hIcon=32, szTip=40..295)
  const buf = Buffer.alloc(976);
  buf.writeUInt32LE(976, 0); // cbSize
  buf.writeBigUInt64LE(BigInt(koffi.address(hwnd)), 8); // hWnd
  buf.writeUInt32LE(1, 16); // uID
  buf.writeUInt32LE(NIF_MESSAGE | NIF_ICON | NIF_TIP, 20); // uFlags
  buf.writeUInt32LE(WM_APP_TRAY, 24); // uCallbackMessage
  if (iconPtr) {
    buf.writeBigUInt64LE(BigInt(koffi.address(iconPtr)), 32); // hIcon
  }
  const tip = String(tipText || "rlcd-deck").slice(0, 120);
  buf.write(tip, 40, 250, "utf16le");
  return buf;
}

function updateTrayIcon(hwnd) {
  if (!workerData.enableTray || !hwnd) return;
  const tip = "RLCD Deck · " + trayLabel + (trayMuted ? " [已静音]" : "");
  const nid = buildNidBuffer(hwnd, hIcon, tip);
  if (!trayAdded) {
    trayAdded = Shell_NotifyIconW(NIM_ADD, nid) !== 0;
  } else {
    Shell_NotifyIconW(NIM_MODIFY, nid);
  }
}

function removeTrayIcon(hwnd) {
  if (!trayAdded || !hwnd) return;
  const nid = buildNidBuffer(hwnd, null, "");
  Shell_NotifyIconW(NIM_DELETE, nid);
  trayAdded = false;
}

function showTrayContextMenu(hwnd) {
  const menu = CreatePopupMenu();
  if (!menu) return;
  AppendMenuW(menu, MF_STRING | MF_GRAYED, 0, "RLCD Deck · " + trayLabel);
  AppendMenuW(menu, MF_SEPARATOR, 0, null);
  AppendMenuW(menu, MF_STRING, TRAY_CMD_OPEN, "打开控制台");
  AppendMenuW(menu, MF_STRING | (trayMuted ? MF_CHECKED : 0), TRAY_CMD_MUTE, trayMuted ? "取消静音" : "静音麦克风");
  AppendMenuW(menu, MF_SEPARATOR, 0, null);
  AppendMenuW(menu, MF_STRING, TRAY_CMD_RESTART, "重启 RLCD Deck");
  AppendMenuW(menu, MF_STRING, TRAY_CMD_EXIT, "退出 RLCD Deck");

  const pt = { x: 0, y: 0 };
  GetCursorPos(pt);
  SetForegroundWindow(hwnd);
  const cmd = TrackPopupMenuEx(menu, TPM_RIGHTALIGN | TPM_BOTTOMALIGN | TPM_RETURNCMD, pt.x, pt.y, hwnd, null);
  DestroyMenu(menu);
  onTrayCommand(cmd);
}

function onTrayCommand(cmd) {
  if (cmd === TRAY_CMD_OPEN) {
    parentPort.postMessage({ type: "tray_open_console", ts: Date.now() });
  } else if (cmd === TRAY_CMD_MUTE) {
    parentPort.postMessage({ type: "tray_toggle_mute", ts: Date.now() });
  } else if (cmd === TRAY_CMD_RESTART) {
    parentPort.postMessage({ type: "tray_restart", ts: Date.now() });
  } else if (cmd === TRAY_CMD_EXIT) {
    parentPort.postMessage({ type: "tray_exit", ts: Date.now() });
  }
}

const wndProc = koffi.register((hwnd, msg, wParam, lParam) => {
  const ts = Date.now();
  if (msg === WM_QUERYENDSESSION) {
    parentPort.postMessage({ type: "query_end_session", lParam: Number(lParam), ts });
    return 1;
  }
  if (msg === WM_ENDSESSION) {
    if (Number(wParam) !== 0) {
      parentPort.postMessage({ type: "end_session_confirmed", lParam: Number(lParam), ts });
    } else {
      parentPort.postMessage({ type: "end_session_cancelled", lParam: Number(lParam), ts });
    }
    return 0;
  }
  if (msg === WM_POWERBROADCAST) {
    const wp = Number(wParam);
    if (wp === PBT_APMSUSPEND) {
      parentPort.postMessage({ type: "power_suspend", ts });
      return 1;
    }
    if (wp === PBT_APMRESUMEAUTOMATIC || wp === PBT_APMRESUMESUSPEND) {
      parentPort.postMessage({
        type: "power_resume",
        reason: wp === PBT_APMRESUMEAUTOMATIC ? "automatic" : "suspend",
        ts,
      });
      return 1;
    }
  }
  if (msg === WM_APP_TRAY_UPDATE) {
    // GetMessageW blocks this worker's JS event loop. Drain queued state on
    // the native wake-up instead of waiting for a parentPort event callback.
    let item;
    while ((item = receiveMessageOnPort(parentPort))) {
      const state = item.message;
      if (state.type !== "update_tray") continue;
      trayMuted = Boolean(state.muted);
      trayLabel = String(state.transportLabel || "离线");
    }
    updateTrayIcon(hwnd);
    return 0;
  }
  if (msg === WM_APP_TRAY) {
    const ev = Number(lParam) & 0xFFFF;
    if (ev === WM_LBUTTONUP || ev === WM_LBUTTONDBLCLK) {
      parentPort.postMessage({ type: "tray_open_console", ts });
      return 0;
    }
    if (ev === WM_RBUTTONUP || ev === WM_CONTEXTMENU) {
      showTrayContextMenu(hwnd);
      return 0;
    }
  }
  if (msg === WM_COMMAND) {
    onTrayCommand(Number(wParam) & 0xFFFF);
    return 0;
  }
  if (msg === WM_CLOSE) {
    removeTrayIcon(hwnd);
    DestroyWindow(hwnd);
    return 0;
  }
  if (msg === WM_DESTROY) {
    removeTrayIcon(hwnd);
    PostQuitMessage(0);
    return 0;
  }
  return DefWindowProcW(hwnd, msg, wParam, lParam);
}, koffi.pointer(WndProcProto));

const hInstance = GetModuleHandleW(null);
const className = workerData.className;
// IMAGE_ICON, LR_LOADFROMFILE. Only the owned handles may be destroyed.
const small = LoadImageW(null, workerData.iconPath, 1, GetSystemMetrics(49), GetSystemMetrics(50), 0x10);
const large = LoadImageW(null, workerData.iconPath, 1, GetSystemMetrics(11), GetSystemMetrics(12), 0x10);
hIcon = small || large || LoadIconW(null, 32512);
function releaseIcons() {
  if (small) DestroyIcon(small);
  if (large) DestroyIcon(large);
}

const atom = RegisterClassExW({
  cbSize: koffi.sizeof(WNDCLASSEXW),
  style: 0,
  lpfnWndProc: wndProc,
  cbClsExtra: 0,
  cbWndExtra: 0,
  hInstance,
  hIcon: large || hIcon,
  hCursor: null,
  hbrBackground: null,
  lpszMenuName: null,
  lpszClassName: className,
  hIconSm: hIcon,
});

// Must be a hidden top-level window (hWndParent = null), NOT HWND_MESSAGE,
// so Windows broadcasts WM_QUERYENDSESSION, WM_ENDSESSION, WM_POWERBROADCAST & tray messages!
const hwnd = atom
  ? CreateWindowExW(0, className, "rlcd-deck-lifecycle", 0, 0, 0, 0, 0, null, null, hInstance, null)
  : null;

if (!hwnd) {
  parentPort.postMessage({ type: "ready", hwndBigInt: "0", trayActive: false, error: "CreateWindowExW failed" });
  if (atom) UnregisterClassW(className, hInstance);
  releaseIcons();
  koffi.unregister(wndProc);
  process.exit(0);
}

if (workerData.enableTray) {
  updateTrayIcon(hwnd);
}

const hwndAddress = BigInt(koffi.address(hwnd));
parentPort.postMessage({ type: "ready", hwndBigInt: hwndAddress.toString(), trayActive: trayAdded });

const msgBuf = { hwnd: null, message: 0, wParam: 0, lParam: 0, time: 0, pt: { x: 0, y: 0 } };
while (GetMessageW(msgBuf, null, 0, 0) > 0) {
  TranslateMessage(msgBuf);
  DispatchMessageW(msgBuf);
}

removeTrayIcon(hwnd);
UnregisterClassW(className, hInstance);
releaseIcons();
koffi.unregister(wndProc);
`;

interface User32SendBindings {
  PostMessageW: (hwnd: bigint, msg: number, wParam: number, lParam: number) => number;
  SendMessageTimeoutW: (
    hwnd: bigint,
    msg: number,
    wParam: number,
    lParam: number,
    fuFlags: number,
    uTimeout: number,
    outResult: bigint[],
  ) => number;
}

let user32Send: User32SendBindings | null | undefined;

/** Keep the main event loop pumping USB and voice while a restart dialog is open. */
export async function confirmSessionRestart(): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const messageBox = koffi.load("user32.dll").func(
    "int __stdcall MessageBoxW(void *hwnd, str16 text, str16 title, uint32 type)",
  );
  return new Promise<boolean>((resolve) => {
    messageBox.async(null, "重启会结束当前托管终端或语音会话。确定重启吗？", "RLCD Deck",
      0x04 | 0x30 | 0x100 | 0x10000, (error: Error | null, button: number) => resolve(!error && button === 6));
  });
}

function getUser32Send(): User32SendBindings | null {
  if (user32Send !== undefined) return user32Send;
  if (process.platform !== "win32") {
    user32Send = null;
    return null;
  }
  try {
    const user32 = koffi.load("user32.dll");
    user32Send = {
      PostMessageW: user32.func(
        "int __stdcall PostMessageW(uintptr hWnd, uint32 Msg, uintptr wParam, intptr lParam)",
      ),
      SendMessageTimeoutW: user32.func(
        "intptr __stdcall SendMessageTimeoutW(uintptr hWnd, uint32 Msg, uintptr wParam, intptr lParam, uint32 fuFlags, uint32 uTimeout, _Out_ uintptr *lpdwResult)",
      ),
    };
  } catch {
    user32Send = null;
  }
  return user32Send;
}

/**
 * Windows session, power lifecycle, and native system tray listener (DEVELOPMENT_PLAN.md §4.6 & §6 M4).
 * - Hidden top-level Win32 window on dedicated worker thread handles WM_QUERYENDSESSION,
 *   WM_ENDSESSION (confirm & cancel), WM_POWERBROADCAST (suspend & resume), and Shell_NotifyIconW
 *   tray icon/menu with 0% idle CPU and zero extra child processes.
 */
export class WindowsLifecycleManager extends EventEmitter {
  private worker: Worker | null = null;
  private hwndAddr = 0n;
  private trayActive = false;
  private readonly signalHandlers: Array<{ sig: NodeJS.Signals; fn: () => void }> = [];
  private started = false;
  private lastResumeEmitMs = 0;
  private lastTrayOpenEmitMs = 0;

  async start(
    installConsoleSignals = true,
    options: { enableTray?: boolean; primaryWindow?: boolean } = {},
  ): Promise<{ hwndAddr: bigint; win32Active: boolean; trayActive: boolean }> {
    if (this.started) {
      return {
        hwndAddr: this.hwndAddr,
        win32Active: this.hwndAddr !== 0n,
        trayActive: this.trayActive,
      };
    }
    this.started = true;

    if (installConsoleSignals) {
      const signals: NodeJS.Signals[] =
        process.platform === "win32" ? ["SIGINT", "SIGBREAK", "SIGTERM"] : ["SIGINT", "SIGTERM"];
      for (const sig of signals) {
        const fn = () => {
          const evt: LifecycleEvent = { type: "console_ctrl", signal: sig, ts: Date.now() };
          this.emit("lifecycle", evt);
          this.emit(evt.type, evt);
        };
        process.on(sig, fn);
        this.signalHandlers.push({ sig, fn });
      }
    }

    if (process.platform !== "win32") {
      return { hwndAddr: 0n, win32Active: false, trayActive: false };
    }

    const req = createRequire(import.meta.url);
    const koffiPath = req.resolve("koffi");
    // A stable Win32 class lets the desktop launcher address only the real
    // singleton. Isolated probes and test windows keep their unique classes.
    const className = options.primaryWindow ? "RlcdDeckMain_v1"
      : `RlcdDeckHiddenWnd_${process.pid}_${Math.floor(Math.random() * 1e6)}`;

    const initRes = await new Promise<{ hwnd: bigint; trayActive: boolean }>((resolve) => {
      const worker = new Worker(WORKER_SCRIPT, {
        eval: true,
        workerData: { koffiPath, className, iconPath: DECK_ICON_PATH, enableTray: Boolean(options.enableTray) },
      });
      this.worker = worker;

      const timer = setTimeout(() => resolve({ hwnd: 0n, trayActive: false }), 3000);
      worker.on("message", (msg: Record<string, unknown>) => {
        if (msg["type"] === "ready") {
          clearTimeout(timer);
          try {
            resolve({
              hwnd: BigInt(String(msg["hwndBigInt"] ?? "0")),
              trayActive: msg["trayActive"] === true,
            });
          } catch {
            resolve({ hwnd: 0n, trayActive: false });
          }
          return;
        }
        this.dispatchEvent(msg as unknown as LifecycleEvent);
      });
      worker.on("error", () => {
        clearTimeout(timer);
        resolve({ hwnd: 0n, trayActive: false });
      });
    });

    this.hwndAddr = initRes.hwnd;
    this.trayActive = initRes.trayActive;
    return {
      hwndAddr: this.hwndAddr,
      win32Active: this.hwndAddr !== 0n,
      trayActive: this.trayActive,
    };
  }

  updateTrayState(state: TrayDisplayState): void {
    if (!this.worker || !this.trayActive) return;
    this.worker.postMessage({
      type: "update_tray",
      muted: state.muted,
      transportLabel: state.transportLabel,
    });
    getUser32Send()?.PostMessageW(this.hwndAddr, WM_APP_TRAY_UPDATE, 0, 0);
  }

  isTrayActive(): boolean {
    return this.trayActive;
  }

  private dispatchEvent(evt: LifecycleEvent): void {
    if (evt.type === "power_resume") {
      const now = Date.now();
      if (now - this.lastResumeEmitMs < 500) return;
      this.lastResumeEmitMs = now;
    }
    if (evt.type === "tray_open_console") {
      const now = Date.now();
      if (now - this.lastTrayOpenEmitMs < 800) return;
      this.lastTrayOpenEmitMs = now;
    }
    this.emit("lifecycle", evt);
    this.emit(evt.type, evt);
  }

  sendWindowMessage(msg: number, wParam = 0, lParam = 0, timeoutMs = 2000): { sent: boolean; result: bigint } {
    if (this.hwndAddr === 0n) return { sent: false, result: 0n };
    const u32 = getUser32Send();
    if (!u32) return { sent: false, result: 0n };
    const out: bigint[] = [0n];
    const ok = u32.SendMessageTimeoutW(this.hwndAddr, msg, wParam, lParam, 0x0002, timeoutMs, out);
    return { sent: ok !== 0, result: BigInt(out[0] ?? 0n) };
  }

  simulateEvent(evt: LifecycleEvent): void {
    this.dispatchEvent(evt);
  }

  getHwnd(): bigint {
    return this.hwndAddr;
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;

    for (const h of this.signalHandlers) {
      process.off(h.sig, h.fn);
    }
    this.signalHandlers.length = 0;

    const w = this.worker;
    const hwnd = this.hwndAddr;
    this.worker = null;
    this.hwndAddr = 0n;
    this.trayActive = false;

    if (hwnd !== 0n) {
      const u32 = getUser32Send();
      u32?.PostMessageW(hwnd, WM_CLOSE, 0, 0);
    }
    if (w) {
      await Promise.race([
        new Promise<void>((resolve) => w.once("exit", () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ]);
      await w.terminate().catch(() => {});
    }
  }
}
