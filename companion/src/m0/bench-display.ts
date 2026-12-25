/**
 * M0 Live Hardware Benchmark: USB Display Streaming, ZLP Boundary, Concurrency & Reconnect
 *
 * Tests against the real ESP32-S3-RLCD-4.2 over USB-Serial/JTAG:
 *   1. Dynamic discovery + Protocol v1 handshake + on-board self-test + peripherals (SHTC3/RTC/ADC)
 *   2. Calibration pattern (4 corners + stripes + checkerboard) + CJK sample card (saves preview PNG)
 *   3. Exact 64-byte USB Bulk ZLP boundary frames (wire length % 64 == 0)
 *   4. Raw 15,000 B sustained throughput with frame_done flow control
 *   5. PackBits sustained throughput (scrolling CJK + dense terminal)
 *   6. Concurrency stress: PackBits frames + 32 KB/s continuous AUDIO_UP + heartbeats + pings + malformed frame injection
 *   7. Disconnect timeout (>1.5s) and clean reconnect recovery
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import {
  Channel,
  encodeFrame,
  packbitsEncode,
} from "../transport/protocol.js";
import {
  UsbSerialLink,
  type FrameDoneEvent,
  listEsp32S3Ports,
} from "../transport/usb-serial-link.js";
import { buildCalibrationPattern, rgbaToSt7305 } from "../renderer/st7305.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CAPTURES_DIR = path.resolve(__dirname, "../../../captures");

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((sorted.length * p) / 100) - 1);
  return sorted[Math.max(0, idx)]!;
}

function renderCjkTestCard(title: string, frameNo: number, dense = false): { fb: Uint8Array; png: Buffer } {
  const canvas = createCanvas(400, 300);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, 400, 300);
  ctx.fillStyle = "#000000";
  ctx.strokeStyle = "#000000";

  // 4 corner orientation markers
  ctx.fillRect(0, 0, 12, 12);
  ctx.strokeRect(388, 1, 11, 11);
  ctx.fillRect(0, 288, 12, 12);
  ctx.fillRect(388, 288, 12, 12);

  // Header bar
  ctx.fillRect(0, 0, 400, 30);
  ctx.fillStyle = "#FFFFFF";
  ctx.font = 'bold 16px "Microsoft YaHei", "SimHei", sans-serif';
  ctx.fillText(`RLCD-DECK M0 · ${title} #${frameNo}`, 16, 21);

  ctx.fillStyle = "#000000";
  if (!dense) {
    ctx.font = 'bold 15px Consolas, "Microsoft YaHei", monospace';
    const items = [
      ["/plan", "先制定分阶段方案，确认后再修改代码"],
      ["/boost", "深度架构规划、多视角评审与严格验收"],
      ["/compact", "压缩当前上下文，释放窗口配额"],
      ["/goal", "长周期自主推进任务直至验收通过"],
      ["/learn", "沉淀高频排查路径与环境配置"],
      ["/schedule", "创建一次性定时提醒或周期巡检"],
    ];
    items.forEach(([cmd, desc], idx) => {
      const y = 58 + idx * 36;
      ctx.font = 'bold 15px Consolas, monospace';
      ctx.fillText(cmd!, 16, y);
      ctx.font = '14px "Microsoft YaHei", sans-serif';
      ctx.fillText(desc!, 112, y);
      ctx.beginPath();
      ctx.moveTo(16, y + 10);
      ctx.lineTo(384, y + 10);
      ctx.stroke();
    });
    ctx.font = '12px Consolas, "Microsoft YaHei", monospace';
    ctx.fillText(`横屏 400×300 · 0=黑 1=白 · KEY切页 BOOT翻页 · F#${frameNo}`, 16, 286);
  } else {
    ctx.font = '13px Consolas, "Microsoft YaHei", monospace';
    for (let row = 0; row < 16; row++) {
      const lineIdx = frameNo + row;
      const line = `[${String(lineIdx).padStart(4, "0")}] 滚屏测试 SPI-DMA=20MHz USB-CDC 帧率验证 0x${((lineIdx * 2654435761) >>> 0).toString(16).padStart(8, "0")}`;
      ctx.fillText(line.slice(0, 48), 8, 48 + row * 15);
    }
  }

  const rgba = ctx.getImageData(0, 0, 400, 300).data;
  const fb = rgbaToSt7305(rgba, 128);
  const png = canvas.toBuffer("image/png");
  return { fb, png };
}

async function runFrameStreamBench(
  link: UsbSerialLink,
  frames: Uint8Array[],
  allowPackbits: boolean,
  durationMs: number,
  maxInFlight = 2,
): Promise<Record<string, unknown>> {
  await link.sendCtrlRequest({ type: "m0_reset_stats" });

  let inFlight = 0;
  const sentTimes = new Map<number, number>();
  const rttsMs: number[] = [];
  const spiUsList: number[] = [];
  let sentCount = 0;
  let doneCount = 0;
  let totalWireBytes = 0;
  let compressedCount = 0;
  let waitResolve: (() => void) | null = null;

  const onDone = (ev: FrameDoneEvent) => {
    doneCount++;
    if (inFlight > 0) inFlight--;
    const tSent = sentTimes.get(ev.seq);
    if (tSent !== undefined) {
      rttsMs.push(performance.now() - tSent);
      sentTimes.delete(ev.seq);
    }
    spiUsList.push(ev.spi_us);
    if (waitResolve) {
      const r = waitResolve;
      waitResolve = null;
      r();
    }
  };

  link.on("frame_done", onDone);
  const t0 = performance.now();
  const deadline = t0 + durationMs;

  while (performance.now() < deadline) {
    while (inFlight >= maxInFlight && performance.now() < deadline) {
      await new Promise<void>((resolve) => {
        waitResolve = resolve;
        setTimeout(resolve, 40);
      });
    }
    const fb = frames[sentCount % frames.length]!;
    const sendStart = performance.now();
    const res = link.sendDisplayFrame(fb, allowPackbits);
    sentTimes.set(res.seq, sendStart);
    inFlight++;
    sentCount++;
    totalWireBytes += res.wireBytes;
    if (res.compressed) compressedCount++;
    await res.written;
  }

  // Drain remaining in-flight
  const drainUntil = performance.now() + 500;
  while (inFlight > 0 && performance.now() < drainUntil) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const elapsedSec = (performance.now() - t0) / 1000;
  link.off("frame_done", onDone);

  const boardStats = await link.sendCtrlRequest({ type: "m0_get_stats" });
  const disp = (boardStats["display"] ?? {}) as Record<string, number>;
  rttsMs.sort((a, b) => a - b);
  spiUsList.sort((a, b) => a - b);

  return {
    mode: allowPackbits ? "packbits" : "raw",
    elapsedSec: Number(elapsedSec.toFixed(2)),
    sentCount,
    doneCount,
    boardCompleted: disp["completed"] ?? 0,
    boardDistinct: disp["distinct"] ?? 0,
    boardOverwritten: disp["overwritten"] ?? 0,
    boardDecodeErrors: disp["decode_errors"] ?? 0,
    effectiveFps: Number(((disp["distinct"] ?? 0) / elapsedSec).toFixed(2)),
    avgWireBytes: Math.round(totalWireBytes / Math.max(1, sentCount)),
    wireKBps: Number((totalWireBytes / elapsedSec / 1024).toFixed(1)),
    compressedRatio: Number((compressedCount / Math.max(1, sentCount)).toFixed(2)),
    e2eLatencyMs: {
      p50: Number(percentile(rttsMs, 50).toFixed(2)),
      p95: Number(percentile(rttsMs, 95).toFixed(2)),
      max: Number((rttsMs[rttsMs.length - 1] ?? 0).toFixed(2)),
    },
    spiTransferMs: {
      p50: Number((percentile(spiUsList, 50) / 1000).toFixed(2)),
      p95: Number((percentile(spiUsList, 95) / 1000).toFixed(2)),
      max: Number(((spiUsList[spiUsList.length - 1] ?? 0) / 1000).toFixed(2)),
    },
  };
}

async function main(): Promise<void> {
  fs.mkdirSync(CAPTURES_DIR, { recursive: true });
  const ports = await listEsp32S3Ports();
  if (ports.length === 0) {
    throw new Error("No ESP32-S3-RLCD-4.2 port (VID_303A&PID_1001) found");
  }
  const portPath = ports[0]!.path;
  console.error(`[M0] Connecting to ${portPath}...`);

  const link = new UsbSerialLink();
  const hello = await link.openAndHandshake(portPath);
  const modeAck = await link.setMode("work", 1);
  const initialStats = await link.sendCtrlRequest({ type: "m0_get_stats" });

  // 1. Send calibration pattern and CJK card, save preview PNG
  const calFb = buildCalibrationPattern();
  const calSent = link.sendDisplayFrame(calFb, true);
  await calSent.written;
  await new Promise((r) => setTimeout(r, 300));

  const cjkCard = renderCjkTestCard("Skill 样图", 1, false);
  fs.writeFileSync(path.join(CAPTURES_DIR, "m0_cjk_preview.png"), cjkCard.png);
  const cjkSent = link.sendDisplayFrame(cjkCard.fb, true);
  await cjkSent.written;
  await new Promise((r) => setTimeout(r, 300));

  // 2. Test exact 64-byte USB Bulk ZLP boundary frames (wire = 64 B and 128 B)
  // Wire = 11 + payloadLen => payloadLen = 53 (wire=64) and payloadLen = 117 (wire=128)
  const zlpPings: number[] = [];
  for (const targetWire of [64, 128, 256]) {
    const baseObj = { type: "m0_ping", pad: "" };
    const reqPayloadLen = targetWire - 11;
    const minLen = JSON.stringify({ ...baseObj, request_id: "req-00000000" }).length;
    const padLen = Math.max(0, reqPayloadLen - minLen);
    const t0 = performance.now();
    await link.sendCtrlRequest({ type: "m0_ping", pad: "x".repeat(padLen) }, 2000);
    zlpPings.push(Number((performance.now() - t0).toFixed(2)));
  }

  // 3. Pre-render 32 distinct scrolling frames (matching Section 7.1 benchmark style!)
  console.error("[M0] Pre-rendering 32 scrolling CJK/terminal frames...");
  const scrollFrames: Uint8Array[] = [];
  const packedSizes: number[] = [];
  for (let i = 0; i < 32; i++) {
    const { fb } = renderCjkTestCard("滚屏基准", i + 1, true);
    scrollFrames.push(fb);
    packedSizes.push(packbitsEncode(fb).length);
  }
  packedSizes.sort((a, b) => a - b);

  // 4. Raw 15,000 B sustained throughput (5 seconds)
  console.error("[M0] Running Raw 15,000 B display benchmark (5s)...");
  const rawBench = await runFrameStreamBench(link, scrollFrames, false, 5000, 2);

  // 5. PackBits sustained throughput (5 seconds)
  console.error("[M0] Running PackBits display benchmark (5s)...");
  const packbitsBench = await runFrameStreamBench(link, scrollFrames, true, 5000, 2);

  // 6. Concurrency stress: PackBits + 32 KB/s simulated AUDIO_UP + heartbeats + pings + bad frame injection (6s)
  console.error("[M0] Running concurrency stress (PackBits + 32 KB/s AUDIO_UP + heartbeat + resync, 6s)...");
  link.audioUpCount = 0;
  link.audioUpBytes = 0;
  await link.sendCtrlRequest({
    type: "m0_sim_audio",
    enabled: true,
    payload_bytes: 640, // 20 ms 16 kHz mono PCM S16LE -> 32 KB/s
    interval_ms: 20,
  });

  // Inject malformed garbage + corrupted CRC frame mid-stream to verify live board resync
  const badCrcFrame = encodeFrame(Channel.LOG_TEXT, 0, 1, new TextEncoder().encode("BAD"));
  badCrcFrame[badCrcFrame.length - 1] = badCrcFrame[badCrcFrame.length - 1]! ^ 0xff;
  await link.sendRawBytes(new Uint8Array([0x55, 0xaa, 0x55, 0x99, 0x00, 0x00, ...badCrcFrame]));

  const concurrentBench = await runFrameStreamBench(link, scrollFrames, true, 6000, 2);

  const pingRtts: number[] = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    await link.sendCtrlRequest({ type: "m0_ping", pc_ts: Date.now() }, 2000, 0);
    pingRtts.push(Number((performance.now() - t0).toFixed(2)));
  }

  await link.sendCtrlRequest({ type: "m0_sim_audio", enabled: false });
  const postStressStats = await link.sendCtrlRequest({ type: "m0_get_stats" });
  const pcAudioUp = { packets: link.audioUpCount, bytes: link.audioUpBytes };

  // Leave clean CJK Skill card on screen before disconnect test
  const finalCard = link.sendDisplayFrame(cjkCard.fb, true);
  await finalCard.written;
  await new Promise((r) => setTimeout(r, 200));

  // 7. Disconnect without bye -> wait 2.1s for board 1.5s heartbeat watchdog -> reconnect & verify!
  console.error("[M0] Testing disconnect watchdog (>1.5s) and reconnect recovery...");
  const tDisc = performance.now();
  await link.close(false);
  await new Promise((r) => setTimeout(r, 2100));

  const link2 = new UsbSerialLink();
  const tReconStart = performance.now();
  const hello2 = await link2.openAndHandshake(portPath, 4000);
  const reconnectMs = Number((performance.now() - tReconStart).toFixed(2));
  const postReconStats = await link2.sendCtrlRequest({ type: "m0_get_stats" });
  // Put CJK Skill preview card back on screen so display looks crisp
  const restoreCard = link2.sendDisplayFrame(cjkCard.fb, true);
  await restoreCard.written;
  await new Promise((r) => setTimeout(r, 200));
  await link2.close(false);

  const report = {
    timestamp: new Date().toISOString(),
    port: portPath,
    handshake: hello,
    modeReady: modeAck,
    initialBoardStats: initialStats,
    zlp64BoundaryPingMs: zlpPings,
    scrollPackbitsBytes: {
      median: percentile(packedSizes, 50),
      p95: percentile(packedSizes, 95),
    },
    rawBench,
    packbitsBench,
    concurrentBench,
    concurrentAudioUp: {
      pcReceived: pcAudioUp,
      boardReported: postStressStats["sim_audio"],
    },
    concurrentPingMs: pingRtts,
    postStressUsbStats: postStressStats["usb"],
    pcParserStats: link.getParserStats(),
    reconnectRecovery: {
      offlineWaitMs: Math.round(performance.now() - tDisc),
      handshakeMs: reconnectMs,
      newLinkId: hello2.link_id,
      boardLinkDrops: postReconStats["link_drops"],
      boardHeapInternalFree: postReconStats["heap_internal_free"],
      boardHeapInternalLargest: postReconStats["heap_internal_largest"],
      boardHeapPsramFree: postReconStats["heap_psram_free"],
    },
  };

  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
