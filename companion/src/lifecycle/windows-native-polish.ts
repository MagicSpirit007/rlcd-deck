import fs from "node:fs";
import path from "node:path";
import koffi from "koffi";

const ERROR_ALREADY_EXISTS = 183;
const HKEY_CURRENT_USER = 0x80000001;
const KEY_READ = 0x20019;
const KEY_WRITE = 0x20006;
const REG_SZ = 1;

interface Kernel32MutexBindings {
  CreateMutexW: (lpMutexAttributes: null, bInitialOwner: number, lpName: string) => unknown;
  GetLastError: () => number;
  ReleaseMutex: (hMutex: unknown) => number;
  CloseHandle: (hObject: unknown) => number;
}

interface Advapi32RegBindings {
  RegCreateKeyExW: (
    hKey: number,
    lpSubKey: string,
    Reserved: number,
    lpClass: null,
    dwOptions: number,
    samDesired: number,
    lpSecurityAttributes: null,
    phkResult: bigint[],
    lpdwDisposition: number[],
  ) => number;
  RegOpenKeyExW: (
    hKey: number,
    lpSubKey: string,
    ulOptions: number,
    samDesired: number,
    phkResult: bigint[],
  ) => number;
  RegSetValueExW: (
    hKey: bigint,
    lpValueName: string,
    Reserved: number,
    dwType: number,
    lpData: Buffer,
    cbData: number,
  ) => number;
  RegQueryValueExW: (
    hKey: bigint,
    lpValueName: string,
    lpReserved: null,
    lpType: number[],
    lpData: Buffer | null,
    lpcbData: number[],
  ) => number;
  RegDeleteValueW: (hKey: bigint, lpValueName: string) => number;
  RegCloseKey: (hKey: bigint) => number;
}

let kernel32Mutex: Kernel32MutexBindings | null | undefined;
let advapi32Reg: Advapi32RegBindings | null | undefined;

function getKernel32Mutex(): Kernel32MutexBindings | null {
  if (kernel32Mutex !== undefined) return kernel32Mutex;
  if (process.platform !== "win32") {
    kernel32Mutex = null;
    return null;
  }
  try {
    const k32 = koffi.load("kernel32.dll");
    kernel32Mutex = {
      CreateMutexW: k32.func("void * __stdcall CreateMutexW(void *lpAttr, int bInitialOwner, str16 lpName)"),
      GetLastError: k32.func("uint32 __stdcall GetLastError()"),
      ReleaseMutex: k32.func("int __stdcall ReleaseMutex(void *hMutex)"),
      CloseHandle: k32.func("int __stdcall CloseHandle(void *hObject)"),
    };
  } catch {
    kernel32Mutex = null;
  }
  return kernel32Mutex;
}

function getAdvapi32Reg(): Advapi32RegBindings | null {
  if (advapi32Reg !== undefined) return advapi32Reg;
  if (process.platform !== "win32") {
    advapi32Reg = null;
    return null;
  }
  try {
    const adv = koffi.load("advapi32.dll");
    advapi32Reg = {
      RegCreateKeyExW: adv.func(
        "int32 __stdcall RegCreateKeyExW(uintptr hKey, str16 lpSubKey, uint32 Reserved, str16 lpClass, uint32 dwOptions, uint32 samDesired, void *lpSec, _Out_ uintptr *phkResult, _Out_ uint32 *lpdwDisposition)",
      ),
      RegOpenKeyExW: adv.func(
        "int32 __stdcall RegOpenKeyExW(uintptr hKey, str16 lpSubKey, uint32 ulOptions, uint32 samDesired, _Out_ uintptr *phkResult)",
      ),
      RegSetValueExW: adv.func(
        "int32 __stdcall RegSetValueExW(uintptr hKey, str16 lpValueName, uint32 Reserved, uint32 dwType, uint8 *lpData, uint32 cbData)",
      ),
      RegQueryValueExW: adv.func(
        "int32 __stdcall RegQueryValueExW(uintptr hKey, str16 lpValueName, void *lpReserved, _Out_ uint32 *lpType, _Out_ uint8 *lpData, _Inout_ uint32 *lpcbData)",
      ),
      RegDeleteValueW: adv.func("int32 __stdcall RegDeleteValueW(uintptr hKey, str16 lpValueName)"),
      RegCloseKey: adv.func("int32 __stdcall RegCloseKey(uintptr hKey)"),
    };
  } catch {
    advapi32Reg = null;
  }
  return advapi32Reg;
}

/**
 * Pure Win32 `CreateMutexW` single-instance guard (zero subprocesses, zero lockfile race!).
 */
export class WindowsSingleInstanceLock {
  private readonly mutexName: string;
  private handle: unknown = null;
  private acquired = false;

  constructor(mutexName = "Local\\RlcdDeckCompanionSingleInstance_v1") {
    this.mutexName = mutexName;
  }

  acquire(): { acquired: boolean; alreadyRunning: boolean } {
    if (this.acquired) return { acquired: true, alreadyRunning: false };
    const k32 = getKernel32Mutex();
    if (!k32) {
      this.acquired = true;
      return { acquired: true, alreadyRunning: false };
    }
    const h = k32.CreateMutexW(null, 1, this.mutexName);
    const err = k32.GetLastError();
    if (!h) {
      return { acquired: false, alreadyRunning: false };
    }
    if (err === ERROR_ALREADY_EXISTS) {
      k32.CloseHandle(h);
      return { acquired: false, alreadyRunning: true };
    }
    this.handle = h;
    this.acquired = true;
    return { acquired: true, alreadyRunning: false };
  }

  isAcquired(): boolean {
    return this.acquired;
  }

  release(): void {
    if (!this.handle) {
      this.acquired = false;
      return;
    }
    const k32 = getKernel32Mutex();
    try {
      k32?.ReleaseMutex(this.handle);
      k32?.CloseHandle(this.handle);
    } catch {
      // ignore
    }
    this.handle = null;
    this.acquired = false;
  }
}

export interface AutoStartStatus {
  supported: boolean;
  enabled: boolean;
  command: string | null;
  launcherPath: string;
  registryKey: string;
  valueName: string;
}

/**
 * Windows HKCU silent auto-start manager using pure in-process `advapi32.dll` via `koffi`
 * (zero `reg.exe` / PowerShell subprocesses!).
 * Generates a silent `.vbs` wrapper in `dataDir` that launches Node.js with window style 0 (hidden)
 * so login auto-start pops up ZERO console windows.
 */
export class WindowsAutoStartManager {
  private readonly dataDir: string;
  private readonly subKey: string;
  private readonly valueName: string;
  private readonly entryScriptPath: string;

  constructor(options: {
    dataDir: string;
    entryScriptPath?: string;
    registrySubKey?: string;
    valueName?: string;
  }) {
    this.dataDir = options.dataDir;
    this.subKey = options.registrySubKey ?? "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
    this.valueName = options.valueName ?? "RlcdDeckCompanion";
    this.entryScriptPath =
      options.entryScriptPath ?? path.resolve(process.cwd(), "dist", "index.js");
  }

  getLauncherPath(): string {
    return path.join(this.dataDir, "rlcd-deck-silent-launch.vbs");
  }

  buildCommand(): string {
    const launcher = this.getLauncherPath();
    return `wscript.exe //B //NoLogo "${launcher}"`;
  }

  private writeSilentLauncherScript(): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const nodeExe = process.execPath.replace(/"/g, '""');
    const entry = this.entryScriptPath.replace(/"/g, '""');
    const workDir = path.dirname(path.dirname(this.entryScriptPath)).replace(/"/g, '""');
    const vbs = [
      "Option Explicit",
      'Dim sh: Set sh = CreateObject("WScript.Shell")',
      `sh.CurrentDirectory = "${workDir}"`,
      `sh.Run """${nodeExe}"" ""${entry}"" --tray", 0, False`,
      "",
    ].join("\r\n");
    fs.writeFileSync(this.getLauncherPath(), vbs, "utf8");
  }

  getStatus(): AutoStartStatus {
    const adv = getAdvapi32Reg();
    const base: AutoStartStatus = {
      supported: adv !== null,
      enabled: false,
      command: null,
      launcherPath: this.getLauncherPath(),
      registryKey: `HKCU\\${this.subKey}`,
      valueName: this.valueName,
    };
    if (!adv) return base;

    const hKeyOut: bigint[] = [0n];
    const rcOpen = adv.RegOpenKeyExW(HKEY_CURRENT_USER, this.subKey, 0, KEY_READ, hKeyOut);
    if (rcOpen !== 0 || !hKeyOut[0]) return base;

    try {
      const typeOut = [0];
      const sizeOut = [1024];
      const buf = Buffer.alloc(1024);
      const rcQ = adv.RegQueryValueExW(hKeyOut[0], this.valueName, null, typeOut, buf, sizeOut);
      if (rcQ === 0 && sizeOut[0]! >= 2) {
        const str = buf.subarray(0, sizeOut[0]!).toString("utf16le").replace(/\0+$/, "");
        if (str.trim()) {
          base.enabled = true;
          base.command = str;
        }
      }
    } finally {
      adv.RegCloseKey(hKeyOut[0]);
    }
    return base;
  }

  setEnabled(enabled: boolean): AutoStartStatus {
    const adv = getAdvapi32Reg();
    if (!adv) return this.getStatus();

    const hKeyOut: bigint[] = [0n];
    const dispOut = [0];
    const rc = adv.RegCreateKeyExW(
      HKEY_CURRENT_USER,
      this.subKey,
      0,
      null,
      0,
      KEY_WRITE,
      null,
      hKeyOut,
      dispOut,
    );
    if (rc !== 0 || !hKeyOut[0]) return this.getStatus();

    try {
      if (enabled) {
        this.writeSilentLauncherScript();
        const cmd = this.buildCommand();
        const wide = Buffer.from(cmd + "\0", "utf16le");
        adv.RegSetValueExW(hKeyOut[0], this.valueName, 0, REG_SZ, wide, wide.length);
      } else {
        adv.RegDeleteValueW(hKeyOut[0], this.valueName);
      }
    } finally {
      adv.RegCloseKey(hKeyOut[0]);
    }
    return this.getStatus();
  }
}
