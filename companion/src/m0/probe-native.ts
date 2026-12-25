/**
 * M0 Native Module & Toolchain Probe
 *
 * Loads and actively invokes every required native Node addon on this Windows host:
 *   1. serialport
 *   2. koffi (+ in-process nvml.dll probe, zero nvidia-smi.exe / wmic.exe spawned)
 *   3. @napi-rs/canvas (400x300 CJK + corner rendering -> ST7305 packing)
 *   4. node-pty (spawn pwsh/powershell echo and clean exit)
 *   5. sherpa-onnx-node (addon load + API surface check)
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { rgbaToSt7305 } from "../renderer/st7305.js";
import { packbitsEncode } from "../transport/protocol.js";

const require = createRequire(import.meta.url);

interface ProbeResult {
  name: string;
  ok: boolean;
  version?: string;
  details: Record<string, unknown>;
  error?: string;
}

function getPkgVersion(pkgName: string): string {
  try {
    const pkgJsonPath = require.resolve(`${pkgName}/package.json`);
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

async function probeSerialport(): Promise<ProbeResult> {
  const name = "serialport";
  try {
    const { SerialPort } = await import("serialport");
    const ports = await SerialPort.list();
    const espPorts = ports.filter(
      (p) =>
        p.vendorId?.toUpperCase() === "303A" && p.productId?.toUpperCase() === "1001",
    );
    return {
      name,
      ok: true,
      version: getPkgVersion("serialport"),
      details: {
        totalPorts: ports.length,
        esp32s3Ports: espPorts.map((p) => ({
          path: p.path,
          pnpId: p.pnpId,
          serialNumber: p.serialNumber,
          manufacturer: p.manufacturer,
        })),
      },
    };
  } catch (err) {
    return { name, ok: false, details: {}, error: String(err) };
  }
}

async function probeKoffiNvml(): Promise<ProbeResult> {
  const name = "koffi+nvml";
  try {
    const koffi = (await import("koffi")).default;
    const kernel32 = koffi.load("kernel32.dll");
    const GetTickCount64 = kernel32.func("uint64 __stdcall GetTickCount64()");
    const tickCount = Number(GetTickCount64());

    // Try loading nvml.dll in-process (Windows driver path or System32)
    const nvmlCandidates = [
      "nvml.dll",
      path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "nvml.dll"),
      path.join(
        process.env["ProgramFiles"] ?? "C:\\Program Files",
        "NVIDIA Corporation",
        "NVSMI",
        "nvml.dll",
      ),
    ];

    let nvmlPathUsed: string | null = null;
    let nvmlInfo: Record<string, unknown> = { available: false };

    for (const candidate of nvmlCandidates) {
      try {
        const nvml = koffi.load(candidate);
        nvmlPathUsed = candidate;
        const NvmlUtilization = koffi.struct("nvmlUtilization_t", {
          gpu: "uint",
          memory: "uint",
        });
        const nvmlInit_v2 = nvml.func("int nvmlInit_v2()");
        const nvmlShutdown = nvml.func("int nvmlShutdown()");
        const nvmlDeviceGetCount_v2 = nvml.func("int nvmlDeviceGetCount_v2(_Out_ uint *count)");
        const nvmlDeviceGetHandleByIndex_v2 = nvml.func(
          "int nvmlDeviceGetHandleByIndex_v2(uint index, _Out_ void **device)",
        );
        const nvmlDeviceGetName = nvml.func(
          "int nvmlDeviceGetName(void *device, _Out_ char *name, uint length)",
        );
        const nvmlDeviceGetUtilizationRates = nvml.func(
          "int nvmlDeviceGetUtilizationRates(void *device, _Out_ nvmlUtilization_t *util)",
        );
        const nvmlDeviceGetTemperature = nvml.func(
          "int nvmlDeviceGetTemperature(void *device, int sensorType, _Out_ uint *temp)",
        );

        const initRc = nvmlInit_v2();
        if (initRc === 0) {
          const countArr = [0];
          const countRc = nvmlDeviceGetCount_v2(countArr);
          const devices: Array<Record<string, unknown>> = [];
          if (countRc === 0 && countArr[0]! > 0) {
            for (let idx = 0; idx < countArr[0]!; idx++) {
              const handleOut = [null];
              if (nvmlDeviceGetHandleByIndex_v2(idx, handleOut) === 0 && handleOut[0]) {
                const nameBuf = Buffer.alloc(96);
                nvmlDeviceGetName(handleOut[0], nameBuf, nameBuf.length);
                const gpuName = nameBuf.toString("utf8").replace(/\0.*$/, "");
                const util = { gpu: 0, memory: 0 };
                const utilRc = nvmlDeviceGetUtilizationRates(handleOut[0], util);
                const tempArr = [0];
                const tempRc = nvmlDeviceGetTemperature(handleOut[0], 0, tempArr);
                devices.push({
                  index: idx,
                  name: gpuName,
                  utilRc,
                  gpuPercent: util.gpu,
                  memPercent: util.memory,
                  tempRc,
                  tempC: tempArr[0],
                });
              }
            }
          }
          nvmlShutdown();
          nvmlInfo = {
            available: true,
            dll: nvmlPathUsed,
            deviceCount: countArr[0],
            devices,
          };
        } else {
          nvmlInfo = { available: false, dll: nvmlPathUsed, initRc };
        }
        break;
      } catch {
        // Try next candidate
      }
    }

    return {
      name,
      ok: true,
      version: getPkgVersion("koffi"),
      details: {
        kernel32TickCountMs: tickCount,
        nvml: nvmlInfo,
      },
    };
  } catch (err) {
    return { name, ok: false, details: {}, error: String(err) };
  }
}

async function probeCanvas(): Promise<ProbeResult> {
  const name = "@napi-rs/canvas";
  try {
    const { createCanvas } = await import("@napi-rs/canvas");
    const t0 = performance.now();
    const canvas = createCanvas(400, 300);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, 400, 300);
    ctx.fillStyle = "#000000";
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = 2;
    ctx.strokeRect(2, 2, 396, 296);
    ctx.font = 'bold 20px "Microsoft YaHei", "SimHei", sans-serif';
    ctx.fillText("RLCD-DECK M0 中文测试 400×300", 20, 44);
    ctx.font = '14px Consolas, "Microsoft YaHei", monospace';
    ctx.fillText("/plan  制定分阶段执行计划并等待确认", 20, 84);
    ctx.fillText("/boost 深度架构规划与多视角验证", 20, 112);
    const imgData = ctx.getImageData(0, 0, 400, 300);
    const tRender = performance.now() - t0;

    const t1 = performance.now();
    const fb = rgbaToSt7305(imgData.data, 128);
    const packed = packbitsEncode(fb);
    const tPack = performance.now() - t1;

    let blackPixels = 0;
    for (let i = 0; i < fb.length; i++) {
      const inv = (~fb[i]!) & 0xff;
      // popcount
      let v = inv;
      while (v) {
        blackPixels += v & 1;
        v >>>= 1;
      }
    }

    return {
      name,
      ok: blackPixels > 1000 && packed.length < 15000,
      version: getPkgVersion("@napi-rs/canvas"),
      details: {
        renderMs: Number(tRender.toFixed(2)),
        packMs: Number(tPack.toFixed(2)),
        blackPixels,
        packedBytes: packed.length,
        compressionRatio: Number((packed.length / 15000).toFixed(3)),
      },
    };
  } catch (err) {
    return { name, ok: false, details: {}, error: String(err) };
  }
}

async function probeNodePty(): Promise<ProbeResult> {
  const name = "node-pty";
  try {
    const pty = await import("node-pty");
    const output = await new Promise<{ exitCode: number; text: string }>((resolve, reject) => {
      const shell = process.env["ComSpec"] ?? "cmd.exe";
      const term = pty.spawn(shell, ["/c", "echo RLCD_PTY_OK"], {
        name: "xterm-256color",
        cols: 50,
        rows: 18,
        cwd: process.cwd(),
        env: {
          PATH: process.env["PATH"] ?? "",
          SystemRoot: process.env["SystemRoot"] ?? "C:\\Windows",
          ComSpec: shell,
        },
      });
      let acc = "";
      const timer = setTimeout(() => {
        term.kill();
        reject(new Error("node-pty probe timed out"));
      }, 8000);
      term.onData((d) => {
        acc += d;
      });
      term.onExit(({ exitCode }) => {
        clearTimeout(timer);
        resolve({ exitCode, text: acc });
      });
    });

    return {
      name,
      ok: output.exitCode === 0 && output.text.includes("RLCD_PTY_OK"),
      version: getPkgVersion("node-pty"),
      details: {
        exitCode: output.exitCode,
        matchedMarker: output.text.includes("RLCD_PTY_OK"),
      },
    };
  } catch (err) {
    return { name, ok: false, details: {}, error: String(err) };
  }
}

async function probeSherpaOnnx(): Promise<ProbeResult> {
  const name = "sherpa-onnx-node";
  try {
    const sherpa = require("sherpa-onnx-node") as Record<string, unknown>;
    const exportsList = Object.keys(sherpa).sort();
    const hasKeywordSpotter = typeof sherpa["KeywordSpotter"] === "function";
    return {
      name,
      ok: hasKeywordSpotter,
      version: getPkgVersion("sherpa-onnx-node"),
      details: {
        hasKeywordSpotter,
        exportCount: exportsList.length,
        sampleExports: exportsList.slice(0, 12),
      },
    };
  } catch (err) {
    return { name, ok: false, details: {}, error: String(err) };
  }
}

async function main(): Promise<void> {
  const results = [
    await probeSerialport(),
    await probeKoffiNvml(),
    await probeCanvas(),
    await probeNodePty(),
    await probeSherpaOnnx(),
  ];

  const report = {
    timestamp: new Date().toISOString(),
    node: {
      version: process.version,
      arch: process.arch,
      platform: process.platform,
      abi: process.versions.modules,
      osRelease: os.release(),
    },
    probes: results,
    allPassed: results.every((r) => r.ok),
  };

  console.log(JSON.stringify(report, null, 2));
  if (!report.allPassed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
