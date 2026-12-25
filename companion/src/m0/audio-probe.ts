/**
 * M0 Real Hardware Audio + Full Resource Budget Probe
 *
 * Drives the real ESP32-S3-RLCD-4.2 over Protocol v1 to measure:
 *   1. PCF85063 RTC time_sync & readback
 *   2. ES8311 + ES7210 4-slot TDM silence floor, playback tracking, cross-correlation & lag (verifies MIC3!)
 *   3. ESP-SR AFE AEC comparison: MR vs MMR (playback-only ERLE + muted ambient floor + RAM deltas)
 *   4. Full Resource Budget: Opus 16kHz 20ms smoke, LittleFS dual-slot atomic commit,
 *      LVGL 9.5 + ThorVG animated expression FPS while 16kHz full-duplex audio DMA runs concurrently!
 */
import { UsbSerialLink, listEsp32S3Ports } from "../transport/usb-serial-link.js";

async function main(): Promise<void> {
  const ports = await listEsp32S3Ports();
  if (ports.length === 0) {
    throw new Error("No ESP32-S3-RLCD-4.2 port (VID_303A&PID_1001) found");
  }
  const portPath = ports[0]!.path;
  console.error(`[M0-Probe] Connecting to ${portPath}...`);

  const link = new UsbSerialLink();
  const hello = await link.openAndHandshake(portPath, 5000);
  console.error(`[M0-Probe] Handshake OK: ${hello.device_id} fw=${hello.fw_version}`);

  // 1. Sync PCF85063 RTC clock and verify readback
  const now = new Date();
  const rtcSync = await link.sendCtrlRequest(
    {
      type: "time_sync",
      year: now.getFullYear(),
      month: now.getMonth() + 1,
      day: now.getDate(),
      hour: now.getHours(),
      minute: now.getMinutes(),
      second: now.getSeconds(),
    },
    3000,
  );

  // 2. Hardware 4-slot TDM + ES8311 playback probe (tests two ref gains to check headroom)
  console.error("[M0-Probe] Running ES8311 + ES7210 4-slot TDM playback correlation probe...");
  const slotProbe0db = await link.sendCtrlRequest(
    { type: "m0_audio_slot_probe", volume_db: -6, mic_gain_db: 24, ref_gain_db: 0, duration_ms: 1400 },
    20000,
  );
  const slotProbe6db = await link.sendCtrlRequest(
    { type: "m0_audio_slot_probe", volume_db: -6, mic_gain_db: 24, ref_gain_db: 6, duration_ms: 1400 },
    20000,
  );

  // Pick non-clipping ref gain for AEC bench
  const slots6 = (slotProbe6db["slots"] as Array<Record<string, number>> | undefined) ?? [];
  const refSlotIdx = Number(slotProbe6db["detected_ref_slot"] ?? 1);
  const ref6Clip = slots6[refSlotIdx]?.["play_clip_count"] ?? 0;
  const bestRefGain = ref6Clip === 0 ? 6 : 0;

  // 3. ESP-SR AFE AEC benchmarks: MR vs MMR (playback-only echo cancellation + muted floor)
  console.error(`[M0-Probe] Running ESP-SR AFE MR vs MMR benchmarks (ref_gain=${bestRefGain}dB)...`);
  const aecMrPlay = await link.sendCtrlRequest(
    {
      type: "m0_audio_aec_bench",
      format: "MR",
      volume_db: -6,
      mic_gain_db: 24,
      ref_gain_db: bestRefGain,
      duration_ms: 2800,
      tx_muted: false,
    },
    20000,
  );
  const aecMmrPlay = await link.sendCtrlRequest(
    {
      type: "m0_audio_aec_bench",
      format: "MMR",
      volume_db: -6,
      mic_gain_db: 24,
      ref_gain_db: bestRefGain,
      duration_ms: 2800,
      tx_muted: false,
    },
    20000,
  );
  const aecMmrQuiet = await link.sendCtrlRequest(
    {
      type: "m0_audio_aec_bench",
      format: "MMR",
      volume_db: -6,
      mic_gain_db: 24,
      ref_gain_db: bestRefGain,
      duration_ms: 1600,
      tx_muted: true,
    },
    20000,
  );

  // 4. Full Resource Budget bench: Opus + LittleFS + LVGL 9.5/ThorVG concurrent with live audio duplex
  console.error("[M0-Probe] Running M0 Resource Budget bench (Opus + LittleFS + ThorVG 4s concurrent audio)...");
  const budgetBench = await link.sendCtrlRequest(
    { type: "m0_budget_bench", duration_ms: 4000 },
    25000,
  );

  const finalStats = await link.sendCtrlRequest({ type: "m0_get_stats" }, 5000);
  await link.close(false);

  const report = {
    timestamp: new Date().toISOString(),
    port: portPath,
    handshake: hello,
    rtcSync,
    slotProbe0db,
    slotProbe6db,
    selectedRefGainDb: bestRefGain,
    aecBench: {
      MR_playback: aecMrPlay,
      MMR_playback: aecMmrPlay,
      MMR_muted_ambient: aecMmrQuiet,
    },
    budgetBench,
    finalStats,
  };

  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
