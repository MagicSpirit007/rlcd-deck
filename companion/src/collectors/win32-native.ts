import koffi from "koffi";
import os from "node:os";

export interface RunningProcessInfo {
  pid: number;
  ppid: number;
  exeName: string; // lower-case basename, e.g. "codex.exe"
}

export interface NvmlSample {
  name: string;
  utilPercent: number;
  memPercent: number;
  tempC: number;
}

export interface WinMemorySample {
  loadPercent: number;
  totalBytes: number;
  availBytes: number;
}

export interface WinNetTotals {
  inOctets: bigint;
  outOctets: bigint;
  activeAdapters: number;
}

// ---------- Lazy-loaded Win32 / NVML handles (ZERO subprocesses) ----------

interface Win32KernelBindings {
  GlobalMemoryStatusEx: (buf: Record<string, unknown>) => number;
  memStructSize: number;
  CreateToolhelp32Snapshot: (flags: number, pid: number) => unknown;
  Process32FirstW: (snap: unknown, pe: Record<string, unknown>) => number;
  Process32NextW: (snap: unknown, pe: Record<string, unknown>) => number;
  CloseHandle: (h: unknown) => number;
  peStructSize: number;
}

let kernelBindings: Win32KernelBindings | null | undefined;

function getKernelBindings(): Win32KernelBindings | null {
  if (kernelBindings !== undefined) return kernelBindings;
  if (process.platform !== "win32") {
    kernelBindings = null;
    return null;
  }
  try {
    const kernel32 = koffi.load("kernel32.dll");
    const MEMORYSTATUSEX = koffi.struct("RLCD_MEMORYSTATUSEX", {
      dwLength: "uint32",
      dwMemoryLoad: "uint32",
      ullTotalPhys: "uint64",
      ullAvailPhys: "uint64",
      ullTotalPageFile: "uint64",
      ullAvailPageFile: "uint64",
      ullTotalVirtual: "uint64",
      ullAvailVirtual: "uint64",
      ullAvailExtendedVirtual: "uint64",
    });
    const PROCESSENTRY32W = koffi.struct("RLCD_PROCESSENTRY32W", {
      dwSize: "uint32",
      cntUsage: "uint32",
      th32ProcessID: "uint32",
      th32DefaultHeapID: "uintptr",
      th32ModuleID: "uint32",
      cntThreads: "uint32",
      th32ParentProcessID: "uint32",
      pcPriClassBase: "int32",
      dwFlags: "uint32",
      szExeFile: koffi.array("uint16", 260),
    });

    kernelBindings = {
      GlobalMemoryStatusEx: kernel32.func(
        "int __stdcall GlobalMemoryStatusEx(_Inout_ RLCD_MEMORYSTATUSEX *lpBuffer)",
      ),
      memStructSize: koffi.sizeof(MEMORYSTATUSEX),
      CreateToolhelp32Snapshot: kernel32.func(
        "void * __stdcall CreateToolhelp32Snapshot(uint32 dwFlags, uint32 th32ProcessID)",
      ),
      Process32FirstW: kernel32.func(
        "int __stdcall Process32FirstW(void *hSnapshot, _Inout_ RLCD_PROCESSENTRY32W *lppe)",
      ),
      Process32NextW: kernel32.func(
        "int __stdcall Process32NextW(void *hSnapshot, _Inout_ RLCD_PROCESSENTRY32W *lppe)",
      ),
      CloseHandle: kernel32.func("int __stdcall CloseHandle(void *hObject)"),
      peStructSize: koffi.sizeof(PROCESSENTRY32W),
    };
  } catch {
    kernelBindings = null;
  }
  return kernelBindings;
}

export function readWindowsMemory(): WinMemorySample {
  const k = getKernelBindings();
  if (k) {
    try {
      const mem: Record<string, unknown> = {
        dwLength: k.memStructSize,
        dwMemoryLoad: 0,
        ullTotalPhys: 0n,
        ullAvailPhys: 0n,
        ullTotalPageFile: 0n,
        ullAvailPageFile: 0n,
        ullTotalVirtual: 0n,
        ullAvailVirtual: 0n,
        ullAvailExtendedVirtual: 0n,
      };
      if (k.GlobalMemoryStatusEx(mem)) {
        return {
          loadPercent: Number(mem["dwMemoryLoad"] ?? 0),
          totalBytes: Number(mem["ullTotalPhys"] ?? 0),
          availBytes: Number(mem["ullAvailPhys"] ?? 0),
        };
      }
    } catch {
      // fall back to Node os
    }
  }
  const totalBytes = os.totalmem();
  const availBytes = os.freemem();
  const loadPercent = totalBytes > 0 ? Math.round(((totalBytes - availBytes) / totalBytes) * 100) : 0;
  return { loadPercent, totalBytes, availBytes };
}

export function listRunningProcesses(): RunningProcessInfo[] {
  const k = getKernelBindings();
  if (!k) return [];
  const TH32CS_SNAPPROCESS = 0x00000002;
  const snap = k.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (!snap) return [];

  const result: RunningProcessInfo[] = [];
  try {
    const pe: Record<string, unknown> = {
      dwSize: k.peStructSize,
      cntUsage: 0,
      th32ProcessID: 0,
      th32DefaultHeapID: 0,
      th32ModuleID: 0,
      cntThreads: 0,
      th32ParentProcessID: 0,
      pcPriClassBase: 0,
      dwFlags: 0,
      szExeFile: new Array<number>(260).fill(0),
    };
    if (k.Process32FirstW(snap, pe)) {
      do {
        const arr = pe["szExeFile"] as number[];
        let end = arr.indexOf(0);
        if (end < 0) end = arr.length;
        const u16 = Uint16Array.from(arr.slice(0, end));
        const exeName = Buffer.from(u16.buffer, u16.byteOffset, u16.byteLength)
          .toString("utf16le")
          .toLowerCase();
        result.push({
          pid: Number(pe["th32ProcessID"] ?? 0),
          ppid: Number(pe["th32ParentProcessID"] ?? 0),
          exeName,
        });
      } while (k.Process32NextW(snap, pe));
    }
  } finally {
    k.CloseHandle(snap);
  }
  return result;
}

// ---------- iphlpapi.dll GetIfTable2 (64-bit Rx/Tx counters) ----------

interface IpHlpBindings {
  GetIfTable2: (outPtr: unknown[]) => number;
  FreeMibTable: (ptr: unknown) => void;
  rowType: ReturnType<typeof koffi.struct>;
}

let iphlpBindings: IpHlpBindings | null | undefined;

function getIpHlpBindings(): IpHlpBindings | null {
  if (iphlpBindings !== undefined) return iphlpBindings;
  if (process.platform !== "win32") {
    iphlpBindings = null;
    return null;
  }
  try {
    const iphlpapi = koffi.load("iphlpapi.dll");
    const MIB_IF_ROW2 = koffi.struct("RLCD_MIB_IF_ROW2", {
      InterfaceLuid: "uint64",
      InterfaceIndex: "uint32",
      InterfaceGuid: koffi.array("uint8", 16),
      Alias: koffi.array("uint16", 257),
      Description: koffi.array("uint16", 257),
      PhysicalAddressLength: "uint32",
      PhysicalAddress: koffi.array("uint8", 32),
      PermanentPhysicalAddress: koffi.array("uint8", 32),
      Mtu: "uint32",
      Type: "uint32",
      TunnelType: "uint32",
      MediaType: "uint32",
      PhysicalMediumType: "uint32",
      AccessType: "uint32",
      DirectionType: "uint32",
      InterfaceAndOperStatusFlags: "uint8",
      OperStatus: "uint32",
      AdminStatus: "uint32",
      MediaConnectState: "uint32",
      NetworkGuid: koffi.array("uint8", 16),
      ConnectionType: "uint32",
      TransmitLinkSpeed: "uint64",
      ReceiveLinkSpeed: "uint64",
      InOctets: "uint64",
      InUcastPkts: "uint64",
      InNUcastPkts: "uint64",
      InDiscards: "uint64",
      InErrors: "uint64",
      InUnknownProtos: "uint64",
      InUcastOctets: "uint64",
      InMulticastOctets: "uint64",
      InBroadcastOctets: "uint64",
      OutOctets: "uint64",
      OutUcastPkts: "uint64",
      OutNUcastPkts: "uint64",
      OutDiscards: "uint64",
      OutErrors: "uint64",
      OutUcastOctets: "uint64",
      OutMulticastOctets: "uint64",
      OutBroadcastOctets: "uint64",
      OutQLen: "uint64",
    });
    iphlpBindings = {
      GetIfTable2: iphlpapi.func("uint32 __stdcall GetIfTable2(_Out_ void **Table)"),
      FreeMibTable: iphlpapi.func("void __stdcall FreeMibTable(void *Memory)"),
      rowType: MIB_IF_ROW2,
    };
  } catch {
    iphlpBindings = null;
  }
  return iphlpBindings;
}

export function readNetworkTotals(): WinNetTotals | null {
  const b = getIpHlpBindings();
  if (!b) return null;
  const ptrOut: unknown[] = [null];
  const rc = b.GetIfTable2(ptrOut);
  if (rc !== 0 || !ptrOut[0]) return null;
  try {
    const numEntries = koffi.decode(ptrOut[0], "uint32") as number;
    if (!Number.isFinite(numEntries) || numEntries <= 0 || numEntries > 4096) {
      return { inOctets: 0n, outOctets: 0n, activeAdapters: 0 };
    }
    const rows = koffi.decode(ptrOut[0], 8, koffi.array(b.rowType, numEntries)) as Array<{
      Type: number;
      OperStatus: number;
      InterfaceAndOperStatusFlags: number;
      InOctets: number | bigint;
      OutOctets: number | bigint;
    }>;
    let inOctets = 0n;
    let outOctets = 0n;
    let activeAdapters = 0;
    for (const r of rows) {
      // HardwareInterface bit 0 == 1, OperStatus == 1 (IfOperStatusUp), Type != 24 (Loopback)
      const isHardware = (r.InterfaceAndOperStatusFlags & 1) !== 0;
      if (isHardware && r.OperStatus === 1 && r.Type !== 24) {
        inOctets += BigInt(r.InOctets);
        outOctets += BigInt(r.OutOctets);
        activeAdapters += 1;
      }
    }
    return { inOctets, outOctets, activeAdapters };
  } finally {
    b.FreeMibTable(ptrOut[0]);
  }
}

// ---------- nvml.dll (In-process NVIDIA GPU monitoring, ZERO nvidia-smi.exe!) ----------

interface NvmlBindings {
  nvmlInit_v2: () => number;
  nvmlShutdown: () => number;
  nvmlDeviceGetHandleByIndex_v2: (index: number, outHandle: unknown[]) => number;
  nvmlDeviceGetName: (handle: unknown, buf: Buffer, len: number) => number;
  nvmlDeviceGetUtilizationRates: (handle: unknown, util: { gpu: number; memory: number }) => number;
  nvmlDeviceGetTemperature: (handle: unknown, sensor: number, outTemp: number[]) => number;
  nvmlDeviceGetMemoryInfo: (
    handle: unknown,
    mem: { total: number | bigint; free: number | bigint; used: number | bigint },
  ) => number;
}

class NvmlSession {
  private bindings: NvmlBindings | null | undefined;
  private initialized = false;
  private deviceHandle: unknown = null;
  private gpuName = "";

  private ensureBindings(): NvmlBindings | null {
    if (this.bindings !== undefined) return this.bindings;
    if (process.platform !== "win32") {
      this.bindings = null;
      return null;
    }
    try {
      const nvml = koffi.load("nvml.dll");
      const NvmlUtilization = koffi.struct("RLCD_NvmlUtilization", {
        gpu: "uint32",
        memory: "uint32",
      });
      const NvmlMemory = koffi.struct("RLCD_NvmlMemory", {
        total: "uint64",
        free: "uint64",
        used: "uint64",
      });
      this.bindings = {
        nvmlInit_v2: nvml.func("int nvmlInit_v2()"),
        nvmlShutdown: nvml.func("int nvmlShutdown()"),
        nvmlDeviceGetHandleByIndex_v2: nvml.func(
          "int nvmlDeviceGetHandleByIndex_v2(uint32 index, _Out_ void **device)",
        ),
        nvmlDeviceGetName: nvml.func(
          "int nvmlDeviceGetName(void *device, _Out_ uint8 *name, uint32 length)",
        ),
        nvmlDeviceGetUtilizationRates: nvml.func(
          "int nvmlDeviceGetUtilizationRates(void *device, _Out_ RLCD_NvmlUtilization *utilization)",
        ),
        nvmlDeviceGetTemperature: nvml.func(
          "int nvmlDeviceGetTemperature(void *device, uint32 sensorType, _Out_ uint32 *temp)",
        ),
        nvmlDeviceGetMemoryInfo: nvml.func(
          "int nvmlDeviceGetMemoryInfo(void *device, _Out_ RLCD_NvmlMemory *memory)",
        ),
      };
      // keep reference to prevent GC
      void NvmlUtilization;
      void NvmlMemory;
    } catch {
      this.bindings = null;
    }
    return this.bindings;
  }

  sample(): { ok: true; data: NvmlSample } | { ok: false; error: string } {
    const b = this.ensureBindings();
    if (!b) return { ok: false, error: "nvml.dll unavailable" };

    try {
      if (!this.initialized) {
        const rc = b.nvmlInit_v2();
        if (rc !== 0) return { ok: false, error: `nvmlInit_v2 failed (${rc})` };
        this.initialized = true;
      }
      if (!this.deviceHandle) {
        const handleOut: unknown[] = [null];
        const rc = b.nvmlDeviceGetHandleByIndex_v2(0, handleOut);
        if (rc !== 0 || !handleOut[0]) {
          return { ok: false, error: `nvmlDeviceGetHandleByIndex_v2 failed (${rc})` };
        }
        this.deviceHandle = handleOut[0];
        const nameBuf = Buffer.alloc(96);
        if (b.nvmlDeviceGetName(this.deviceHandle, nameBuf, nameBuf.length) === 0) {
          const nul = nameBuf.indexOf(0);
          this.gpuName = nameBuf.subarray(0, nul >= 0 ? nul : nameBuf.length).toString("utf8");
        } else {
          this.gpuName = "NVIDIA GPU";
        }
      }

      const util = { gpu: 0, memory: 0 };
      const uRc = b.nvmlDeviceGetUtilizationRates(this.deviceHandle, util);
      if (uRc !== 0) {
        this.deviceHandle = null;
        return { ok: false, error: `nvmlDeviceGetUtilizationRates failed (${uRc})` };
      }

      const tempOut = [0];
      const tRc = b.nvmlDeviceGetTemperature(this.deviceHandle, 0, tempOut);
      if (tRc !== 0) {
        this.deviceHandle = null;
        return { ok: false, error: `nvmlDeviceGetTemperature failed (${tRc})` };
      }

      let memPercent = util.memory;
      const memInfo = { total: 0n, free: 0n, used: 0n };
      if (b.nvmlDeviceGetMemoryInfo(this.deviceHandle, memInfo) === 0) {
        const total = Number(memInfo.total);
        const used = Number(memInfo.used);
        if (total > 0) {
          memPercent = Math.round((used / total) * 100);
        }
      }

      return {
        ok: true,
        data: {
          name: this.gpuName || "NVIDIA GPU",
          utilPercent: util.gpu,
          memPercent,
          tempC: tempOut[0] ?? 0,
        },
      };
    } catch (err) {
      this.deviceHandle = null;
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  shutdown(): void {
    if (this.initialized && this.bindings) {
      try {
        this.bindings.nvmlShutdown();
      } catch {
        // ignore
      }
    }
    this.initialized = false;
    this.deviceHandle = null;
  }
}

export const sharedNvmlSession = new NvmlSession();

// ---------- Windows Credential Manager (advapi32.dll) ----------

interface CredBindings {
  CredWriteW: (cred: Record<string, unknown>, flags: number) => number;
  CredReadW: (target: string, type: number, flags: number, outPtr: unknown[]) => number;
  CredDeleteW: (target: string, type: number, flags: number) => number;
  CredFree: (ptr: unknown) => void;
  credStruct: ReturnType<typeof koffi.struct>;
}

let credBindings: CredBindings | null | undefined;

function getCredBindings(): CredBindings | null {
  if (credBindings !== undefined) return credBindings;
  if (process.platform !== "win32") {
    credBindings = null;
    return null;
  }
  try {
    const advapi32 = koffi.load("advapi32.dll");
    const CREDENTIALW = koffi.struct("RLCD_CREDENTIALW", {
      Flags: "uint32",
      Type: "uint32",
      TargetName: "str16",
      Comment: "str16",
      LastWrittenLow: "uint32",
      LastWrittenHigh: "uint32",
      CredentialBlobSize: "uint32",
      CredentialBlob: "uint8 *",
      Persist: "uint32",
      AttributeCount: "uint32",
      Attributes: "void *",
      TargetAlias: "str16",
      UserName: "str16",
    });
    credBindings = {
      CredWriteW: advapi32.func("int __stdcall CredWriteW(RLCD_CREDENTIALW *Credential, uint32 Flags)"),
      CredReadW: advapi32.func(
        "int __stdcall CredReadW(str16 TargetName, uint32 Type, uint32 Flags, _Out_ void **Credential)",
      ),
      CredDeleteW: advapi32.func(
        "int __stdcall CredDeleteW(str16 TargetName, uint32 Type, uint32 Flags)",
      ),
      CredFree: advapi32.func("void __stdcall CredFree(void *Buffer)"),
      credStruct: CREDENTIALW,
    };
  } catch {
    credBindings = null;
  }
  return credBindings;
}

export interface SecretStore {
  get(key: string): string | null;
  set(key: string, value: string): boolean;
  delete(key: string): boolean;
  has(key: string): boolean;
}

export class WindowsCredentialStore implements SecretStore {
  private readonly prefix: string;

  constructor(prefix = "rlcd-deck/") {
    this.prefix = prefix;
  }

  private target(key: string): string {
    return `${this.prefix}${key}`;
  }

  get(key: string): string | null {
    const b = getCredBindings();
    if (!b) return null;
    const outPtr: unknown[] = [null];
    const ok = b.CredReadW(this.target(key), 1, 0, outPtr);
    if (!ok || !outPtr[0]) return null;
    try {
      const rec = koffi.decode(outPtr[0], b.credStruct) as {
        CredentialBlobSize: number;
        CredentialBlob: unknown;
      };
      if (!rec.CredentialBlob || rec.CredentialBlobSize <= 0) return "";
      const bytes = koffi.decode(
        rec.CredentialBlob,
        koffi.array("uint8", rec.CredentialBlobSize),
      ) as number[];
      return Buffer.from(bytes).toString("utf8");
    } finally {
      b.CredFree(outPtr[0]);
    }
  }

  set(key: string, value: string): boolean {
    const b = getCredBindings();
    if (!b) return false;
    const blob = Buffer.from(value, "utf8");
    const ok = b.CredWriteW(
      {
        Flags: 0,
        Type: 1, // CRED_TYPE_GENERIC
        TargetName: this.target(key),
        Comment: "rlcd-deck PC companion credential",
        LastWrittenLow: 0,
        LastWrittenHigh: 0,
        CredentialBlobSize: blob.length,
        CredentialBlob: blob,
        Persist: 2, // CRED_PERSIST_LOCAL_MACHINE
        AttributeCount: 0,
        Attributes: null,
        TargetAlias: null,
        UserName: "rlcd-deck",
      },
      0,
    );
    return ok !== 0;
  }

  delete(key: string): boolean {
    const b = getCredBindings();
    if (!b) return false;
    return b.CredDeleteW(this.target(key), 1, 0) !== 0;
  }

  has(key: string): boolean {
    const v = this.get(key);
    return typeof v === "string" && v.length > 0;
  }
}

export class MemorySecretStore implements SecretStore {
  private readonly map = new Map<string, string>();
  get(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  set(key: string, value: string): boolean {
    this.map.set(key, value);
    return true;
  }
  delete(key: string): boolean {
    return this.map.delete(key);
  }
  has(key: string): boolean {
    const v = this.map.get(key);
    return typeof v === "string" && v.length > 0;
  }
}
