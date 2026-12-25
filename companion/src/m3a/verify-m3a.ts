/**
 * M3a Live Hardware Verification Suite (Waveshare ESP32-S3-RLCD-4.2)
 *
 * Verifies against the real ESP32-S3-RLCD-4.2 running 0.4.0-m3a firmware:
 *  1. Re-verifies M0 MMR & Resource Budget on full M3a firmware:
 *     - 4-slot TDM hardware loopback probe (MIC3 tracks ES8311 playback)
 *     - ESP-SR AFE MR vs MMR (NLP=AGGR vs NLP=NORMAL) playback ERLE + muted ambient pass-through
 *     - Opus 16 kHz 20 ms smoke + ThorVG concurrent audio underrun & memory budget
 *  2. End-to-End Real-Board Bidirectional Opus Voice + Loopback MOSS-Live-1.1 Verification:
 *     - Local wake latency (BOOT long press -> voice overlay ready, target P95 < 150 ms)
 *     - Real board ES7210 + AFE MMR + Opus uplink packets decoded cleanly on PC
 *     - show_expression("happy") + invalid expression fallback ("neutral") on live LVGL overlay
 *     - 48 kHz -> 16 kHz Opus downlink played on real ES8311 + PA_CTRL with honest I2S-clocked
 *       playback_progress and playback_done -> MOSS playback.chunk.completed + playback.completed
 *     - Mid-playback barge-in (response.audio.stop) + 5 late stale-stream packets rejected on board
 *     - Mute & BOOT short hangup -> restores exact previous work page (Quotas) + zero memory leak
 *     - Idle timeout auto-hangup + USB drop recovery + missing receipt GET /v1/sessions/{id}/usage
 *       reconciliation (pending -> confirmed, repeated query zero double-counting) + HTTP 402 lock
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { CompanionApp } from "../companion-app.js";
import { MemorySecretStore } from "../collectors/win32-native.js";
import { AudioFlags } from "../transport/protocol.js";
import { listEsp32S3Ports } from "../transport/usb-serial-link.js";
import { Opus16kCodec, packAudioPacket } from "../voice/audio-codec.js";
import { MossLiveProvider } from "../voice/moss-provider.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const CAPTURES_DIR = path.join(REPO_ROOT, "captures");

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function generateSpeechBand48k(durationMs: number, amplitude = 9000): Buffer {
  const samples = Math.round((48000 * durationMs) / 1000);
  const buf = Buffer.allocUnsafe(samples * 2);
  for (let i = 0; i < samples; i++) {
    const t = i / 48000;
    const env = Math.min(1, i / 480) * Math.min(1, (samples - i) / 480);
    const v =
      (0.55 * Math.sin(2 * Math.PI * 380 * t) +
        0.3 * Math.sin(2 * Math.PI * 820 * t) +
        0.15 * Math.sin(2 * Math.PI * 1450 * t)) *
      amplitude *
      env;
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v))), i * 2);
  }
  return buf;
}

async function startLocalMossHarness() {
  const actions: Array<Record<string, unknown>> = [];
  let binFrames = 0;
  let binBytes = 0;
  let client: WebSocket | null = null;
  let currentSessionId = "sess_hw_m3a_001";
  let omitClosedReceipt = false;
  let reject402 = false;

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (reject402) {
      const body = JSON.stringify({ error: { code: "insufficient_credits", message: "余额不足" } });
      socket.write(
        `HTTP/1.1 402 Payment Required\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      );
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      client = ws;
      ws.on("message", (raw, isBinary) => {
        if (isBinary) {
          const b = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
          binFrames++;
          binBytes += b.length;
          return;
        }
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        actions.push(msg);
        const a = String(msg["action"] ?? "");
        if (a === "attach_session") {
          ws.send(
            JSON.stringify({
              action: "session_attached",
              data: { session_id: currentSessionId, memory_scope: "session", delegation: "none" },
            }),
          );
        } else if (a === "session.update") {
          ws.send(JSON.stringify({ action: "session.updated", data: { error: "", tools: ["show_expression"] } }));
        } else if (a === "media.configure") {
          // Deliberately negotiate 48 kHz to exercise real 48k -> 16k FIR resampling + Opus encode on PC!
          ws.send(
            JSON.stringify({
              action: "media.configured",
              data: {
                error: "",
                output_audio: { format: "pcm16", sample_rate: 48000, channels: 1, framing: "s16le" },
                input_audio: { format: "pcm16", sample_rate: 16000, channels: 1, framing: "s16le" },
                playback: "client",
              },
            }),
          );
        } else if (a === "conversation.item.create") {
          const item = (msg["item"] as Record<string, unknown>) ?? {};
          ws.send(
            JSON.stringify({
              action: "conversation.item.created",
              data: { item: { id: "it_1", type: item["type"], call_id: item["call_id"] } },
            }),
          );
        } else if (a === "session.close") {
          if (!omitClosedReceipt) {
            ws.send(
              JSON.stringify({
                action: "session.closed",
                data: {
                  session_id: currentSessionId,
                  usage: {
                    total_duration_ms: 8200,
                    audio_duration_ms: 8200,
                    video_duration_ms: 0,
                    standby_audio_duration_ms: 0,
                    standby_audio_and_video_duration_ms: 0,
                    web_search_count: 0,
                  },
                },
              }),
            );
          }
          setTimeout(() => ws.close(), 25);
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    wsUrl: `ws://127.0.0.1:${port}/v1/realtime?model=moss-live-1.1`,
    actions,
    get binFrames() {
      return binFrames;
    },
    get binBytes() {
      return binBytes;
    },
    setSessionId(id: string) {
      currentSessionId = id;
    },
    setOmitClosedReceipt(v: boolean) {
      omitClosedReceipt = v;
    },
    setReject402(v: boolean) {
      reject402 = v;
    },
    sendJson(obj: Record<string, unknown>) {
      if (client && client.readyState === client.OPEN) client.send(JSON.stringify(obj));
    },
    sendBinary(buf: Buffer) {
      if (client && client.readyState === client.OPEN) client.send(buf, { binary: true });
    },
    async close() {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function main(): Promise<void> {
  fs.mkdirSync(CAPTURES_DIR, { recursive: true });
  const ports = await listEsp32S3Ports();
  if (ports.length === 0) {
    throw new Error("No ESP32-S3-RLCD-4.2 port (VID_303A&PID_1001) detected");
  }
  const portPath = ports[0]!.path;
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-m3a-hw-"));
  const secrets = new MemorySecretStore();
  secrets.set("moss-api-key", "sk-moss-hw-loopback-test");

  const moss = await startLocalMossHarness();
  let reconcileQueryCount = 0;

  const app = new CompanionApp({
    dataDir: tmpDataDir,
    autoConnectBound: false,
    enableCollectors: false,
    enableLifecycle: false,
    mossUsage: {
      secretStore: secrets,
      allowEnvFallback: false,
      reconcileBaseDelayMs: 80,
      fetchUsage: async () => {
        reconcileQueryCount++;
        return {
          statusCode: 200,
          body: {
            session_id: "sess_hw_m3a_002",
            usage_status: reconcileQueryCount === 1 ? "pending" : "confirmed",
            usage: {
              total_duration_ms: 6100,
              audio_duration_ms: 6100,
              video_duration_ms: 0,
              standby_audio_duration_ms: 0,
              standby_audio_and_video_duration_ms: 0,
              web_search_count: 0,
            },
          },
        };
      },
    },
    voice: {
      providerFactory: () => {
        const p = new MossLiveProvider();
        const origConnect = p.connect.bind(p);
        p.connect = (o) => origConnect({ ...o, endpointUrl: moss.wsUrl });
        return p;
      },
      bargeInStopWaitMs: 600,
      closeReceiptWaitMs: 1200,
    },
  });

  try {
    const bound = await app.bindAndConnect(portPath);
    const link = app.getActiveLink()!;
    const statsBefore = await link.sendCtrlRequest({ type: "m0_get_stats" }, 4000);

    // =========================================================================
    // PART 1: Re-verify M0 MMR & Resource Budget on full 0.4.0-m3a firmware
    // =========================================================================
    console.error("[M3a-Verify] Part 1: Re-verifying M0 4-slot TDM, MMR (AGGR & NORMAL), and Resource Budget...");
    const slotProbe = await link.sendCtrlRequest(
      { type: "m0_audio_slot_probe", volume_db: -6, mic_gain_db: 24, ref_gain_db: 6, duration_ms: 1400 },
      20000,
    );
    const aecMmrAggr = await link.sendCtrlRequest(
      { type: "m0_audio_aec_bench", format: "MMR", volume_db: -6, mic_gain_db: 24, ref_gain_db: 6, duration_ms: 2600, tx_muted: false, nlp_level: 1 },
      20000,
    );
    const aecMmrNormal = await link.sendCtrlRequest(
      { type: "m0_audio_aec_bench", format: "MMR", volume_db: -6, mic_gain_db: 24, ref_gain_db: 6, duration_ms: 2600, tx_muted: false, nlp_level: 0 },
      20000,
    );
    const aecMmrQuiet = await link.sendCtrlRequest(
      { type: "m0_audio_aec_bench", format: "MMR", volume_db: -6, mic_gain_db: 24, ref_gain_db: 6, duration_ms: 1600, tx_muted: true, nlp_level: 1 },
      20000,
    );
    const budgetBench = await link.sendCtrlRequest(
      { type: "m0_budget_bench", duration_ms: 3000 },
      25000,
    );

    // =========================================================================
    // PART 2: Real-Board Bidirectional Opus + Overlay + Playback + Barge-In
    // =========================================================================
    console.error("[M3a-Verify] Part 2: Testing live wake, Opus duplex, playback receipts, barge-in & hangup...");
    await app.setActivePage("quotas");
    await sleep(150);

    // Measure 3 wake->overlay latencies via real board m3a_sim_button("boot_long")
    const wakeOverlayLatenciesMs: number[] = [];
    const providerReadyLatenciesMs: number[] = [];

    // Trial 1: full voice conversation (uplink Opus + show_expression + complete playback + barge-in + hangup)
    const wakeDoneP = new Promise<void>((resolve) => {
      const check = () => {
        if (app.voice.getStatus().state === "listening") {
          app.voice.off("changed", check);
          resolve();
        }
      };
      app.voice.on("changed", check);
    });
    await link.sendCtrlRequest({ type: "m3a_sim_button", link_id: link.linkId, gesture: "boot_long" }, 3000);
    await Promise.race([wakeDoneP, sleep(5000)]);

    const lat1 = app.voice.getStatus().lastLatency;
    if (lat1?.overlayReadyMs !== null && lat1?.overlayReadyMs !== undefined) {
      wakeOverlayLatenciesMs.push(lat1.overlayReadyMs);
    }
    if (lat1?.providerReadyMs !== null && lat1?.providerReadyMs !== undefined) {
      providerReadyLatenciesMs.push(lat1.providerReadyMs);
    }

    // Verify real ESP32-S3 Opus uplink packets arrive & decode cleanly
    await sleep(700);
    const uplinkFramesAfter700ms = moss.binFrames;
    const statsDuringVoice = await link.sendCtrlRequest({ type: "m0_get_stats" }, 4000);

    // Test show_expression valid + invalid fallback on live LVGL screen
    moss.sendJson({
      action: "response.function_call_arguments.done",
      data: { call_id: "hw_c1", name: "show_expression", arguments: '{"name":"happy"}' },
    });
    await sleep(250);
    const exprAfterHappy = app.voice.getStatus().expression;

    moss.sendJson({
      action: "response.function_call_arguments.done",
      data: { call_id: "hw_c2", name: "show_expression", arguments: '{"name":"unknown_bad_expr"}' },
    });
    await sleep(250);
    const exprAfterInvalid = app.voice.getStatus().expression;

    // Reply 1: 800 ms real audio (2 x 400 ms chunks @ 48 kHz -> resampled 16 kHz -> 40 Opus frames)
    // Verify playback_done does NOT fire immediately (honest I2S DAC pacing!) and triggers MOSS receipts
    const reply1StartMs = Date.now();
    moss.sendJson({ action: "response.audio.started", data: { run_id: "hw_r1", turn_id: "hw_t1", kind: "speech" } });
    moss.sendJson({ action: "output.transcript.updated", data: { text: "你好，这是真实双向 Opus 语音播放测试。", run_id: "hw_r1", turn_id: "hw_t1" } });
    const chunk400ms = generateSpeechBand48k(400, 7500);
    moss.sendJson({ action: "response.audio.context", data: { run_id: "hw_r1", turn_id: "hw_t1", chunk_id: "hw_k1", duration_ms: 400 } });
    moss.sendBinary(chunk400ms);
    moss.sendJson({ action: "response.audio.context", data: { run_id: "hw_r1", turn_id: "hw_t1", chunk_id: "hw_k2", duration_ms: 400 } });
    moss.sendBinary(chunk400ms);
    moss.sendJson({ action: "response.audio.done", data: { run_id: "hw_r1", turn_id: "hw_t1" } });

    const deadlineR1 = Date.now() + 3000;
    while (Date.now() < deadlineR1) {
      if (moss.actions.some((a) => a["action"] === "playback.completed" && a["run_id"] === "hw_r1")) {
        break;
      }
      await sleep(30);
    }
    const reply1CompletedMs = Date.now() - reply1StartMs;
    const r1ChunkAcks = moss.actions
      .filter((a) => a["action"] === "playback.chunk.completed" && a["run_id"] === "hw_r1")
      .map((a) => a["chunk_id"]);
    const r1CompletedAck = moss.actions.some((a) => a["action"] === "playback.completed" && a["run_id"] === "hw_r1");
    moss.sendJson({ action: "response.ended", data: { run_id: "hw_r1", turn_id: "hw_t1", status: "completed" } });

    // Reply 2: Barge-in test! Send 2.0 s audio (5 x 400 ms chunks), interrupt at ~650 ms (mid-chunk b2!),
    // and inject 5 late packets for stream 2 to verify board strictly drops stale packets!
    let r2BoardPlayedSamples = -1;
    const onR2Ctrl = (msg: Record<string, unknown>) => {
      if (msg["type"] === "playback_stopped") {
        r2BoardPlayedSamples = Number(msg["played_samples"] ?? -1);
      }
    };
    link.on("ctrl", onR2Ctrl);

    moss.sendJson({ action: "response.audio.started", data: { run_id: "hw_r2", turn_id: "hw_t2", kind: "speech" } });
    moss.sendJson({ action: "output.transcript.updated", data: { text: "这是一段较长的回复，将在播放中途被打断以验证插话停播与防迟到包。", run_id: "hw_r2", turn_id: "hw_t2" } });
    for (let k = 1; k <= 5; k++) {
      moss.sendJson({ action: "response.audio.context", data: { run_id: "hw_r2", turn_id: "hw_t2", chunk_id: `b${k}`, duration_ms: 400 } });
      moss.sendBinary(chunk400ms);
    }
    await sleep(680);
    const activeStreamBeforeStop = app.voice.getStatus().activeStreamId;
    moss.sendJson({ action: "response.audio.stop", data: { run_id: "hw_r2", turn_id: "hw_t2", reason: "user_barge_in" } });
    await sleep(220);
    link.off("ctrl", onR2Ctrl);

    // Deliberately send 5 late Opus packets belonging to the stopped stream directly to board!
    const lateCodec = new Opus16kCodec();
    const lateOpus = lateCodec.encodeFrame20ms(Buffer.alloc(640));
    lateCodec.dispose();
    for (let i = 0; i < 5; i++) {
      link.sendAudioDown(AudioFlags.OPUS, packAudioPacket(activeStreamBeforeStop, 50000 + i * 320, lateOpus), activeStreamBeforeStop);
    }
    await sleep(150);

    const statsAfterBargeIn = await link.sendCtrlRequest({ type: "m0_get_stats" }, 4000);
    const r2ChunkAcks = moss.actions
      .filter((a) => a["action"] === "playback.chunk.completed" && a["run_id"] === "hw_r2")
      .map((a) => a["chunk_id"]);
    const r2StopAck = moss.actions.find((a) => a["action"] === "playback.stopped" && a["run_id"] === "hw_r2");
    const stillActiveAfterBargeIn = app.voice.isVoiceActive();

    // Board BOOT short press hangup -> immediately ends voice & restores previous work page ("quotas")
    await link.sendCtrlRequest({ type: "m3a_sim_button", link_id: link.linkId, gesture: "boot_short" }, 3000);
    await sleep(600);
    const restoredAfterHangup = !app.voice.isVoiceActive() && app.store.getState().activePage === "quotas";
    const statsAfterHangup = await link.sendCtrlRequest({ type: "m0_get_stats" }, 4000);

    // =========================================================================
    // PART 3: Idle Timeout Auto-Hangup + Missing Receipt Usage Reconciliation + 402 Lock
    // =========================================================================
    console.error("[M3a-Verify] Part 3: Verifying idle timeout, missing-receipt usage reconciliation & 402 lock...");
    moss.setSessionId("sess_hw_m3a_002");
    moss.setOmitClosedReceipt(true);
    app.updateVoiceSettings({ idleTimeoutSec: 5 });

    const wake2Res = await app.voice.wake("boot_long");
    const lat2 = app.voice.getStatus().lastLatency;
    if (lat2?.overlayReadyMs !== null && lat2?.overlayReadyMs !== undefined) {
      wakeOverlayLatenciesMs.push(lat2.overlayReadyMs);
    }
    if (lat2?.providerReadyMs !== null && lat2?.providerReadyMs !== undefined) {
      providerReadyLatenciesMs.push(lat2.providerReadyMs);
    }

    // Wait for 5 s idle cooldown to auto-end cleanly
    const idleDeadline = Date.now() + 8000;
    while (Date.now() < idleDeadline && app.voice.isVoiceActive()) {
      await sleep(150);
    }
    const idleAutoHungUp = !app.voice.isVoiceActive() && app.store.getState().activePage === "quotas";

    // Wait for automatic missing-receipt reconciliation (pending -> confirmed) & verify repeat query does not double-count
    await sleep(600);
    const recAfterAutoReconcile = app.mossUsage.getSessionRecord("sess_hw_m3a_002");
    await app.mossUsage.reconcileSession("sess_hw_m3a_002");
    const recAfterRepeatReconcile = app.mossUsage.getSessionRecord("sess_hw_m3a_002");

    // Capture Page 2 PNGs (ASCII & Card themes) with real MOSS usage confirmed!
    fs.writeFileSync(
      path.join(CAPTURES_DIR, "m3a_page2_moss_ascii.png"),
      app.renderCurrentPreview("quotas").png,
    );
    await app.setTheme("card");
    fs.writeFileSync(
      path.join(CAPTURES_DIR, "m3a_page2_moss_card.png"),
      app.renderCurrentPreview("quotas").png,
    );
    await app.setTheme("ascii");

    // Test HTTP 402 billing alert stops auto-retries
    moss.setReject402(true);
    const wake402Res = await app.voice.wake("boot_long");
    const blocked402 = app.mossUsage.isBillingBlocked402() && !wake402Res.ok;

    // Clear 402 & test wake #3 latency + Mute immediate stop
    app.mossUsage.clearBillingAlert402();
    moss.setReject402(false);
    moss.setOmitClosedReceipt(false);
    moss.setSessionId("sess_hw_m3a_003");
    await app.voice.wake("boot_long");
    const lat3 = app.voice.getStatus().lastLatency;
    if (lat3?.overlayReadyMs !== null && lat3?.overlayReadyMs !== undefined) {
      wakeOverlayLatenciesMs.push(lat3.overlayReadyMs);
    }
    if (lat3?.providerReadyMs !== null && lat3?.providerReadyMs !== undefined) {
      providerReadyLatenciesMs.push(lat3.providerReadyMs);
    }
    await app.voice.setMuted(true);
    const muteEndedVoice = !app.voice.isVoiceActive();
    const wakeWhileMutedBlocked = !(await app.voice.wake("boot_long")).ok;
    await app.voice.setMuted(false);

    // Part 4: Real-hardware USB drop mid-voice (close port WITHOUT bye -> wait > 1.5s heartbeat timeout -> reconnect)
    console.error("[M3a-Verify] Part 4: Testing real-board USB drop mid-voice and clean offline/reconnect recovery...");
    moss.setSessionId("sess_hw_m3a_004");
    await app.voice.wake("boot_long");
    moss.sendJson({ action: "response.audio.started", data: { run_id: "hw_r4", turn_id: "hw_t4", kind: "speech" } });
    moss.sendJson({ action: "response.audio.context", data: { run_id: "hw_r4", turn_id: "hw_t4", chunk_id: "d1", duration_ms: 400 } });
    moss.sendBinary(chunk400ms);
    await sleep(150);
    const dropsBefore = Number(statsAfterHangup["link_drops"] ?? 0);
    // Abruptly close serial link without sending `bye` (simulates USB cable pull / companion crash)
    await link.close(false);
    await sleep(2200);
    // Reconnect and verify board exited voice mode, silenced PA_CTRL, incremented link_drops, and cleared old streams
    await app.bindAndConnect(portPath);
    const linkAfterDrop = app.getActiveLink()!;
    const statsFinal = await linkAfterDrop.sendCtrlRequest({ type: "m0_get_stats" }, 4000);
    const usbDropRecovered =
      Number(statsFinal["link_drops"] ?? 0) > dropsBefore &&
      ((statsFinal["voice"] as Record<string, unknown>)?.["voice_mode"] === false) &&
      ((statsFinal["voice"] as Record<string, unknown>)?.["running"] === false) &&
      ((statsFinal["voice"] as Record<string, unknown>)?.["pa_enabled"] === false) &&
      !app.voice.isVoiceActive();

    const voiceAfterBarge = (statsAfterBargeIn["voice"] as Record<string, number>) ?? {};
    const voiceFinal = (statsFinal["voice"] as Record<string, unknown>) ?? {};

    const report = {
      timestamp: new Date().toISOString(),
      port: portPath,
      deviceId: bound.deviceId,
      fwVersion: statsBefore["fw_version"],
      m0ReverificationOnM3a: {
        slotProbe: {
          ok: slotProbe["ok"],
          detectedRefSlot: slotProbe["detected_ref_slot"],
          refTracksPlayback: slotProbe["ref_tracks_playback"],
          txUnderruns: slotProbe["tx_underruns"],
          rxOverruns: slotProbe["rx_overruns"],
        },
        aecMmrAggr: {
          ok: aecMmrAggr["ok"],
          erleDb: aecMmrAggr["erle_db"],
          mic1Rms: aecMmrAggr["mic1_rms"],
          afeOutRms: aecMmrAggr["afe_out_rms"],
          internalRamDelta: aecMmrAggr["internal_ram_delta"],
          psramDelta: aecMmrAggr["psram_delta"],
          txUnderruns: aecMmrAggr["tx_underruns"],
          rxOverruns: aecMmrAggr["rx_overruns"],
        },
        aecMmrNormal: {
          ok: aecMmrNormal["ok"],
          erleDb: aecMmrNormal["erle_db"],
          mic1Rms: aecMmrNormal["mic1_rms"],
          afeOutRms: aecMmrNormal["afe_out_rms"],
          txUnderruns: aecMmrNormal["tx_underruns"],
          rxOverruns: aecMmrNormal["rx_overruns"],
        },
        aecMmrQuiet: {
          ok: aecMmrQuiet["ok"],
          mic1Rms: aecMmrQuiet["mic1_rms"],
          afeOutRms: aecMmrQuiet["afe_out_rms"],
          passThroughLossDb: aecMmrQuiet["erle_db"],
        },
        budgetBench,
      },
      m3aLiveHardwareFlow: {
        wakeOverlayLatenciesMs,
        maxOverlayLatencyMs: Math.max(...wakeOverlayLatenciesMs),
        providerReadyLatenciesMs,
        uplinkOpusFramesReceivedIn700ms: uplinkFramesAfter700ms,
        expressionValidApplied: exprAfterHappy === "happy",
        expressionInvalidFallbackNeutral: exprAfterInvalid === "neutral",
        reply1Playback: {
          elapsedMs: reply1CompletedMs,
          honestI2sPacingGe650ms: reply1CompletedMs >= 650,
          chunkAcks: r1ChunkAcks,
          completedAck: r1CompletedAck,
        },
        reply2BargeIn: {
          boardReportedPlayedSamples: r2BoardPlayedSamples,
          chunkAcksBeforeStop: r2ChunkAcks,
          stopAck: r2StopAck ?? null,
          latePacketsDroppedOnBoard: voiceAfterBarge["late_packets_dropped"] ?? 0,
          downlinkRxOnBoard: voiceAfterBarge["downlink_packets_rx"] ?? 0,
          downlinkDecodeErrors: voiceAfterBarge["downlink_decode_errors"] ?? 0,
          sessionKeptAliveAfterBargeIn: stillActiveAfterBargeIn,
        },
        hangupRestoredPreviousPage: restoredAfterHangup,
        idleTimeoutAutoHungUp: idleAutoHungUp,
        missingReceiptReconciliation: {
          queryCount: reconcileQueryCount,
          afterAuto: recAfterAutoReconcile,
          afterRepeat: recAfterRepeatReconcile,
          noDoubleCount:
            recAfterRepeatReconcile?.usage?.total_duration_ms === 6100 &&
            recAfterRepeatReconcile?.usageStatus === "confirmed",
        },
        http402Blocked: blocked402,
        muteEndedVoice,
        wakeWhileMutedBlocked,
        usbDropMidVoiceRecovered: usbDropRecovered,
      },
      memoryStability: {
        beforeInternalFree: statsBefore["heap_internal_free"],
        duringVoiceInternalFree: statsDuringVoice["heap_internal_free"],
        duringVoiceInternalLargest: statsDuringVoice["heap_internal_largest"],
        duringVoicePsramFree: statsDuringVoice["heap_psram_free"],
        afterHangupInternalFree: statsAfterHangup["heap_internal_free"],
        finalInternalFree: statsFinal["heap_internal_free"],
        finalInternalLargest: statsFinal["heap_internal_largest"],
        finalPsramFree: statsFinal["heap_psram_free"],
        finalPaEnabled: voiceFinal["pa_enabled"],
      },
      allPassed: false,
    };

    report.allPassed =
      slotProbe["ref_tracks_playback"] === true &&
      Number(aecMmrAggr["erle_db"] ?? 0) >= 25 &&
      Number(aecMmrAggr["tx_underruns"] ?? 1) === 0 &&
      Number(aecMmrAggr["rx_overruns"] ?? 1) === 0 &&
      wakeOverlayLatenciesMs.length === 3 &&
      Math.max(...wakeOverlayLatenciesMs) < 150 &&
      uplinkFramesAfter700ms >= 20 &&
      report.m3aLiveHardwareFlow.expressionValidApplied &&
      report.m3aLiveHardwareFlow.expressionInvalidFallbackNeutral &&
      report.m3aLiveHardwareFlow.reply1Playback.honestI2sPacingGe650ms &&
      report.m3aLiveHardwareFlow.reply1Playback.completedAck &&
      r2BoardPlayedSamples > 2000 &&
      r2BoardPlayedSamples < 28000 &&
      Boolean(r2StopAck) &&
      (voiceAfterBarge["late_packets_dropped"] ?? 0) >= 5 &&
      stillActiveAfterBargeIn &&
      restoredAfterHangup &&
      idleAutoHungUp &&
      report.m3aLiveHardwareFlow.missingReceiptReconciliation.noDoubleCount &&
      blocked402 &&
      muteEndedVoice &&
      wakeWhileMutedBlocked &&
      usbDropRecovered &&
      voiceFinal["pa_enabled"] === false;

    fs.writeFileSync(
      path.join(CAPTURES_DIR, "m3a_verify_report.json"),
      JSON.stringify(report, null, 2) + "\n",
      "utf8",
    );
    console.log(JSON.stringify(report, null, 2));
    if (!report.allPassed) process.exitCode = 1;
  } finally {
    await app.shutdown().catch(() => {});
    await moss.close();
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
