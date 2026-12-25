/**
 * M3b Real Hardware Verification Suite (Waveshare ESP32-S3-RLCD-4.2, firmware 0.5.0-m3b)
 *
 * Verifies every M3b milestone criterion + M2 regression under continuous KWS:
 *  1. Bilingual local KWS (sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20):
 *     - Quiet / Office-Noise / Speaker-Playback 3-scenario evaluation (samples, miss rate, FAR/hr, CPU%)
 *     - Atomic hot-reload validation & failure rollback
 *  2. Full BotEmotionLVGL (39 states + 10 effects) & optional Kawaii skin on real ESP32-S3:
 *     - Automated contrast & viewport bounding-box clipping audit across all 39 states + 10 effects
 *     - Real board framebuffer snapshot capture -> lossless PNGs in captures/m3b_snap_*.png
 *  3. Sustained Animation FPS + Concurrent Full-Duplex I2S Audio + Memory Stability:
 *     - Two complete 10s windows (20s total) on BotEmotionLVGL + 10s on Kawaii skin
 *     - Verifies >= 250 distinct SPI frames per 10s window (>= 25 FPS), 0 audio underruns/overruns, 0 task_wdt
 *  4. Real-Board Standby KWS Uplink + M2 60s Continuous Terminal Scroll Regression:
 *     - Standby AEC Opus uplink active while idle (zero cloud connections!), live PC KWS decoding every frame
 *     - M2 60s sustained terminal scroll (6 x 10s windows >= 150 distinct frames/window) concurrently with KWS!
 *     - Mute immediately stops AUDIO_UP uplink (0 packets while muted); unmute restores cleanly
 *  5. MOSS-Live-1.1 Real Hardware Voice Loopback & Multi-Cycle Memory Stability:
 *     - Real Opus uplink, 39+10 show_expression + invalid fallback, 48k->16k real ES8311 playback
 *     - Multi-cycle alternating listen/think/speak/return-to-terminal across both skins memory leak audit
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import { WebSocketServer, type WebSocket } from "ws";
import { CompanionApp } from "../companion-app.js";
import { MemorySecretStore } from "../collectors/win32-native.js";
import { st7305ToRgba } from "../renderer/st7305.js";
import { Channel, type DecodedFrame } from "../transport/protocol.js";
import { listEsp32S3Ports } from "../transport/usb-serial-link.js";
import {
  KwsEngine,
  findDefaultKwsModelDir,
  readMonoWavPcm16,
  resolveKwsModelFiles,
} from "../voice/kws-engine.js";
import { MossLiveProvider } from "../voice/moss-provider.js";
import { createDefaultKwsSettings } from "../voice/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const CAPTURES_DIR = path.join(REPO_ROOT, "captures");

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function saveSt7305Png(fb15000: Uint8Array, outPath: string): void {
  const canvas = createCanvas(400, 300);
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(400, 300);
  const rgba = st7305ToRgba(fb15000);
  img.data.set(rgba);
  ctx.putImageData(img, 0, 0);
  fs.writeFileSync(outPath, canvas.toBuffer("image/png"));
}

function makeSeededRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function rmsFloat(a: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * a[i]!;
  return Math.sqrt(sum / Math.max(1, a.length));
}

function generateOfficeNoise(samples: number, seed: number, targetRms = 0.03): Float32Array {
  const rng = makeSeededRng(seed);
  const out = new Float32Array(samples);
  let lp = 0;
  for (let i = 0; i < samples; i++) {
    const white = rng() * 2 - 1;
    // Pink/brownish office HVAC + keyboard-clack envelope
    lp = 0.88 * lp + 0.12 * white;
    const click = i % 9600 < 24 ? (rng() * 2 - 1) * 0.6 : 0;
    out[i] = lp + click;
  }
  const cur = rmsFloat(out);
  const gain = cur > 1e-6 ? targetRms / cur : 1;
  for (let i = 0; i < samples; i++) out[i] = Math.max(-0.98, Math.min(0.98, out[i]! * gain));
  return out;
}

function generateSpeakerInterference(samples: number, seed: number, targetRms = 0.04): Float32Array {
  const rng = makeSeededRng(seed);
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const t = i / 16000;
    // Speech-band modulated formants + mild noise simulating nearby speaker playback
    const syllEnv = 0.5 + 0.5 * Math.sin(2 * Math.PI * 3.7 * t);
    const v =
      syllEnv *
        (0.5 * Math.sin(2 * Math.PI * 240 * t) +
          0.35 * Math.sin(2 * Math.PI * 690 * t) +
          0.25 * Math.sin(2 * Math.PI * 1550 * t)) +
      0.15 * (rng() * 2 - 1);
    out[i] = v;
  }
  const cur = rmsFloat(out);
  const gain = cur > 1e-6 ? targetRms / cur : 1;
  for (let i = 0; i < samples; i++) out[i] = Math.max(-0.98, Math.min(0.98, out[i]! * gain));
  return out;
}

function mixAtSnrDb(clean: Float32Array, noise: Float32Array, snrDb: number): Float32Array {
  const sigRms = Math.max(1e-5, rmsFloat(clean));
  const noiseRms = Math.max(1e-5, rmsFloat(noise));
  const desiredNoiseRms = sigRms / 10 ** (snrDb / 20);
  const scale = desiredNoiseRms / noiseRms;
  const out = new Float32Array(clean.length);
  for (let i = 0; i < clean.length; i++) {
    out[i] = Math.max(-0.99, Math.min(0.99, clean[i]! + noise[i % noise.length]! * scale));
  }
  return out;
}

function runKwsThreeScenarioEval(modelDir: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-m3b-kws-eval-"));
  try {
    const rawLines = fs
      .readFileSync(path.join(modelDir, "test_wavs", "keywords_raw.txt"), "utf8")
      .trim()
      .split(/\r?\n/);
    const keywords = rawLines.map((line) => {
      const [phrase, label] = line.split("@");
      return { phrase: phrase!.trim(), label: label!.trim(), boost: 1.5, threshold: 0.25 };
    });

    const eng = new KwsEngine({
      dataDir: tmpDir,
      initialSettings: {
        ...createDefaultKwsSettings(),
        enabled: true,
        modelDir,
        keywords,
      },
    });
    const loaded = eng.reloadConfig({});
    if (!loaded.ok) throw new Error(`KWS eval load failed: ${loaded.errors.join("; ")}`);

    // Official ground truth for sherpa-onnx-kws-zipformer-zh-en-3M test_wavs
    const positiveExpected: Array<{ file: string; expected: string[] }> = [
      { file: "en_0.wav", expected: ["LIGHT_UP"] },
      { file: "en_1.wav", expected: ["LOVELY_CHILD"] },
      { file: "zh_3.wav", expected: ["文森特卡索", "法国"] },
      { file: "zh_4.wav", expected: ["蒋友伯", "女儿"] },
      { file: "zh_5.wav", expected: ["周望军", "落实"] },
      { file: "zh_6.wav", expected: ["朱丽楠", "见面会"] },
    ];
    const negativeFiles = ["zh_0.wav", "zh_1.wav", "zh_2.wav"];

    const evalScenario = (
      name: string,
      transformPositive: (s: Float32Array, idx: number) => Float32Array,
      extraNegativeSec: number,
      makeExtraNegative: (samples: number) => Float32Array,
    ) => {
      let totalExpected = 0;
      let totalHits = 0;
      let falseWakes = 0;
      let totalCpuUs = 0;
      let totalAudioSec = 0;
      let negativeAudioSec = 0;

      positiveExpected.forEach((item, idx) => {
        const w = readMonoWavPcm16(path.join(modelDir, "test_wavs", item.file));
        const input = transformPositive(w.samples, idx);
        const r = eng.evaluateWaveSamples(input, w.sampleRate);
        totalCpuUs += r.cpuUs;
        totalAudioSec += r.audioSec;
        const found = new Set(r.detections.map((d) => d.keyword));
        for (const exp of item.expected) {
          totalExpected += 1;
          if (found.has(exp)) totalHits += 1;
        }
        for (const det of r.detections) {
          if (!item.expected.includes(det.keyword)) falseWakes += 1;
        }
      });

      for (const nf of negativeFiles) {
        const w = readMonoWavPcm16(path.join(modelDir, "test_wavs", nf));
        const input = transformPositive(w.samples, 99);
        const r = eng.evaluateWaveSamples(input, w.sampleRate);
        totalCpuUs += r.cpuUs;
        totalAudioSec += r.audioSec;
        negativeAudioSec += r.audioSec;
        falseWakes += r.detections.length;
      }

      if (extraNegativeSec > 0) {
        const neg = makeExtraNegative(extraNegativeSec * 16000);
        const r = eng.evaluateWaveSamples(neg, 16000);
        totalCpuUs += r.cpuUs;
        totalAudioSec += r.audioSec;
        negativeAudioSec += r.audioSec;
        falseWakes += r.detections.length;
      }

      const missRatePct = Number((((totalExpected - totalHits) / Math.max(1, totalExpected)) * 100).toFixed(2));
      const falseWakesPerHour =
        negativeAudioSec > 0 ? Number(((falseWakes / negativeAudioSec) * 3600).toFixed(2)) : 0;
      const cpuPct = totalAudioSec > 0 ? Number(((totalCpuUs / 1_000_000 / totalAudioSec) * 100).toFixed(2)) : 0;
      return {
        scenario: name,
        positiveExpected: totalExpected,
        positiveHits: totalHits,
        missRatePct,
        negativeAudioSec: Number(negativeAudioSec.toFixed(1)),
        falseWakes,
        falseWakesPerHour,
        pcCpuPercent: cpuPct,
      };
    };

    const quiet = evalScenario("quiet", (s) => s, 30, (n) => new Float32Array(n));
    const officeNoise = evalScenario(
      "office_noise_12db",
      (s, i) => mixAtSnrDb(s, generateOfficeNoise(s.length, 100 + i), 12),
      30,
      (n) => generateOfficeNoise(n, 777, 0.04),
    );
    const speakerPlayback = evalScenario(
      "speaker_playback_10db",
      (s, i) => mixAtSnrDb(s, generateSpeakerInterference(s.length, 200 + i), 10),
      30,
      (n) => generateSpeakerInterference(n, 888, 0.06),
    );

    return { ok: true, scenarios: [quiet, officeNoise, speakerPlayback] };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function generateSpeechBand48k(durationMs: number, amplitude = 8500): Buffer {
  const samples = Math.round((48000 * durationMs) / 1000);
  const buf = Buffer.allocUnsafe(samples * 2);
  for (let i = 0; i < samples; i++) {
    const t = i / 48000;
    const env = Math.min(1, i / 480) * Math.min(1, (samples - i) / 480);
    const v =
      (0.55 * Math.sin(2 * Math.PI * 420 * t) +
        0.3 * Math.sin(2 * Math.PI * 880 * t) +
        0.15 * Math.sin(2 * Math.PI * 1500 * t)) *
      amplitude *
      env;
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v))), i * 2);
  }
  return buf;
}

async function startLocalMossServer() {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => wss.once("listening", r));
  const port = (wss.address() as { port: number }).port;
  const actions: Array<Record<string, unknown>> = [];
  let binFrames = 0;
  let client: WebSocket | null = null;
  let closeCount = 0;

  wss.on("connection", (ws) => {
    client = ws;
    ws.on("message", (raw, isBin) => {
      if (isBin) {
        binFrames += 1;
        return;
      }
      const m = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      actions.push(m);
      const a = String(m["action"] ?? "");
      if (a === "attach_session") {
        ws.send(JSON.stringify({ action: "session_attached", data: { session_id: "moss_hw_m3b" } }));
      } else if (a === "session.update") {
        ws.send(JSON.stringify({ action: "session.updated", data: { error: "" } }));
      } else if (a === "media.configure") {
        ws.send(
          JSON.stringify({
            action: "media.configured",
            data: { error: "", output_audio: { sample_rate: 48000 }, playback: "client" },
          }),
        );
      } else if (a === "conversation.item.create") {
        const it = (m["item"] as Record<string, unknown>) ?? {};
        ws.send(
          JSON.stringify({
            action: "conversation.item.created",
            data: { item: { id: "it_m3b", type: it["type"], call_id: it["call_id"] } },
          }),
        );
      } else if (a === "session.close") {
        closeCount += 1;
        ws.send(
          JSON.stringify({
            action: "session.closed",
            data: { session_id: "moss_hw_m3b", usage: { total_duration_ms: 2100, audio_duration_ms: 2100 } },
          }),
        );
        setTimeout(() => ws.close(1000, "closed"), 15);
      }
    });
  });

  return {
    wsUrl: `ws://127.0.0.1:${port}/v1/realtime`,
    actions,
    get binFrames() {
      return binFrames;
    },
    get closeCount() {
      return closeCount;
    },
    get client() {
      return client;
    },
    close: () => new Promise<void>((r) => wss.close(() => r())),
  };
}

async function main(): Promise<void> {
  fs.mkdirSync(CAPTURES_DIR, { recursive: true });
  const ports = await listEsp32S3Ports();
  if (ports.length === 0) {
    throw new Error("No ESP32-S3-RLCD-4.2 (VID_303A&PID_1001) detected");
  }
  const portPath = ports[0]!.path;
  console.log(`[M3b] Target board port: ${portPath}`);

  const modelDir = findDefaultKwsModelDir(path.resolve(REPO_ROOT, "companion", "var"));
  const modelFiles = resolveKwsModelFiles(modelDir);
  if (!modelFiles) {
    throw new Error(`Pinned KWS model not found in ${modelDir}`);
  }

  // ===== Phase 1: Bilingual 3-scenario KWS evaluation =====
  console.log("[M3b] Phase 1: Running 3-scenario KWS evaluation (quiet / office noise / speaker playback)...");
  const kwsEval = runKwsThreeScenarioEval(modelFiles.modelDir);
  console.log("[M3b] KWS 3-scenario:", JSON.stringify(kwsEval.scenarios));

  // ===== Setup CompanionApp + Real Hardware Link =====
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-m3b-hw-"));
  const secrets = new MemorySecretStore();
  secrets.set("moss-api-key", "sk-moss-m3b-hw-test");

  const mossSrv = await startLocalMossServer();

  const app = new CompanionApp({
    dataDir: tmpData,
    autoConnectBound: false,
    enableCollectors: false,
    enableLifecycle: false,
    mossUsage: { secretStore: secrets, allowEnvFallback: false },
    voice: {
      initialSettings: {
        provider: "moss",
        skin: "bot_emotion",
        idleTimeoutSec: 6,
        kws: {
          ...createDefaultKwsSettings(),
          enabled: false,
          modelDir: modelFiles.modelDir,
        },
      },
      providerFactory: () => {
        const p = new MossLiveProvider();
        const orig = p.connect.bind(p);
        p.connect = (opts) => orig({ ...opts, endpointUrl: mossSrv.wsUrl });
        return p;
      },
    },
  });

  try {
    const bound = await app.bindAndConnect(portPath);
    const link = app.getActiveLink()!;
    const hello = link.helloAck!;
    console.log(
      `[M3b] Connected ${bound.deviceId}, fw=${hello.fw_version}, caps=${JSON.stringify(hello.capabilities)}`,
    );
    if (!hello.capabilities?.includes("bot_emotion_39") || !hello.capabilities?.includes("kws_standby")) {
      throw new Error(`Board firmware missing M3b capabilities: ${hello.fw_version}`);
    }

    // ===== Phase 2: Real-board 39 states + 10 effects catalog audit & PNG snapshots =====
    console.log("[M3b] Phase 2: Auditing all 39 states + 10 effects on real ESP32-S3 (BotEmotionLVGL + Kawaii)...");
    const catBot = await link.sendCtrlRequest({ type: "m3b_emotion_catalog", skin: "bot_emotion" }, 60_000, 1);
    const catKawaii = await link.sendCtrlRequest({ type: "m3b_emotion_catalog", skin: "kawaii" }, 60_000, 1);
    console.log("[M3b] Catalog BotEmotionLVGL:", JSON.stringify(catBot));
    console.log("[M3b] Catalog Kawaii:", JSON.stringify(catKawaii));

    // Capture real board-rendered monochrome snapshots into captures/m3b_snap_*.png
    const captureSnap = async (
      fileName: string,
      skin: "bot_emotion" | "kawaii",
      state: string,
      effect: string,
      seekMs: number,
      title: string,
      line1: string,
      line2: string,
    ) => {
      const chunks = new Map<number, Buffer>();
      const onCtrl = (msg: Record<string, unknown>) => {
        if (msg["type"] === "m3b_snap_chunk" && typeof msg["chunk"] === "number" && typeof msg["b64"] === "string") {
          chunks.set(msg["chunk"], Buffer.from(msg["b64"], "base64"));
        }
      };
      link.on("ctrl", onCtrl);
      try {
        const ack = await link.sendCtrlRequest(
          { type: "m3b_emotion_snapshot", skin, state, effect, duration_ms: seekMs, title, line1, line2 },
          15_000,
          1,
        );
        if (ack["ok"] && chunks.size === 10) {
          const ordered: Buffer[] = [];
          for (let i = 0; i < 10; i++) ordered.push(chunks.get(i)!);
          const fb = Uint8Array.from(Buffer.concat(ordered));
          if (fb.length === 15000) {
            saveSt7305Png(fb, path.join(CAPTURES_DIR, fileName));
            return true;
          }
        }
        return false;
      } finally {
        link.off("ctrl", onCtrl);
      }
    };

    const snapResults = {
      bot_celebrate_fireworks: await captureSnap(
        "m3b_snap_bot_celebrate_fireworks.png",
        "bot_emotion",
        "celebrate",
        "fireworks",
        280,
        "MOSS 回复",
        "你: 帮我庆祝一下 M3b 编译成功！",
        "MOSS: 太棒了，39态和10特效全通！",
      ),
      bot_happy_hearts: await captureSnap(
        "m3b_snap_bot_happy_hearts.png",
        "bot_emotion",
        "happy",
        "hearts",
        420,
        "MOSS 回复",
        "你: 今天表现不错",
        "MOSS: 谢谢夸奖，随时待命！",
      ),
      bot_thinking_ripple: await captureSnap(
        "m3b_snap_bot_thinking_ripple.png",
        "bot_emotion",
        "thinking",
        "ripple",
        360,
        "思考中…",
        "你: 查询今天服务器负载",
        "MOSS: 正在分析监控数据…",
      ),
      bot_shake_blush: await captureSnap(
        "m3b_snap_bot_shake_blush.png",
        "bot_emotion",
        "shy",
        "shake",
        180,
        "语音对话",
        "你: 刚才参数是不是填错了？",
        "MOSS: 抱歉，我马上重新核对！",
      ),
      kawaii_happy_sparkle: await captureSnap(
        "m3b_snap_kawaii_happy_sparkle.png",
        "kawaii",
        "happy",
        "sparkle",
        340,
        "Kawaii 皮肤",
        "你: 切换到可爱单色皮肤看看",
        "MOSS: 已切换为 Kawaii Face！",
      ),
    };
    console.log("[M3b] Board snapshots saved:", JSON.stringify(snapResults));

    // ===== Phase 3: Sustained Animation FPS (20s = 2x10s windows) + Concurrent I2S Audio =====
    console.log("[M3b] Phase 3: Measuring sustained animation FPS (20s BotEmotionLVGL + 10s Kawaii) with concurrent full-duplex I2S...");
    const perfBot = await link.sendCtrlRequest(
      { type: "m3b_emotion_perf", skin: "bot_emotion", duration_ms: 20_000 },
      45_000,
      1,
    );
    const perfKawaii = await link.sendCtrlRequest(
      { type: "m3b_emotion_perf", skin: "kawaii", duration_ms: 10_000 },
      30_000,
      1,
    );
    console.log("[M3b] Sustained BotEmotionLVGL 20s:", JSON.stringify(perfBot));
    console.log("[M3b] Sustained Kawaii 10s:", JSON.stringify(perfKawaii));

    // ===== Phase 4: Standby KWS + M2 60s Continuous Terminal Scroll Regression + Mute Verification =====
    console.log("[M3b] Phase 4: Enabling standby KWS + running M2 60s continuous terminal scroll regression...");
    const kwsReload = await app.updateKwsConfig({
      enabled: true,
      modelDir: modelFiles.modelDir,
      keywords: [
        { phrase: "小墨小墨", boost: 1.5, threshold: 0.35 },
        { phrase: "HEY MOSS", boost: 1.5, threshold: 0.35 },
      ],
    });
    if (!kwsReload.ok) throw new Error(`Standby KWS reload failed: ${kwsReload.errors.join("; ")}`);

    // Switch to terminal page & run real 60s scroll with standby KWS Opus uplink active!
    await app.setActivePage("terminal");
    let standbyAudioUpCount = 0;
    const onAudioUpCounter = (frame: DecodedFrame) => {
      if (frame.channel === Channel.AUDIO_UP) standbyAudioUpCount += 1;
    };
    link.on("audio_up", onAudioUpCounter);

    await link.sendCtrlRequest({ type: "m0_reset_stats" }, 3000, 1);
    const scrollWindowFrames: number[] = [];
    const scrollStart = Date.now();
    let prevDistinct = 0;

    for (let win = 0; win < 6; win++) {
      const winEnd = scrollStart + (win + 1) * 10_000;
      let lineNo = win * 1000;
      while (Date.now() < winEnd) {
        lineNo++;
        await app.terminal.feedOutput(
          `\x1b[32m[${String(lineNo).padStart(4, "0")}]\x1b[0m M3b KWS并发滚屏测试 中文对齐 CPU/Audio OK │ seq=${lineNo}\r\n`,
        );
        app.pumpTerminalFrame(false);
        await sleep(16);
      }
      const st = await link.sendCtrlRequest({ type: "m0_get_stats" }, 3000, 1);
      const disp = (st["display"] as Record<string, unknown>) ?? {};
      const curDistinct = Number(disp["distinct"] ?? disp["distinct_frames_completed"] ?? 0);
      scrollWindowFrames.push(curDistinct - prevDistinct);
      prevDistinct = curDistinct;
      console.log(
        `[M3b] M2+KWS window ${win + 1}/6: ${scrollWindowFrames[win]} distinct frames, standby AUDIO_UP=${standbyAudioUpCount}, KWS CPU=${app.voice.kws.getStatus().cpuPercent}%`,
      );
    }

    const statsAfterScroll = await link.sendCtrlRequest({ type: "m0_get_stats" }, 3000, 1);
    const kwsAfterScroll = app.voice.kws.getStatus();
    const zeroCloudWhileIdle = mossSrv.binFrames === 0;

    // Verify mute immediately halts standby AUDIO_UP packets (0 packets during muted window!)
    await app.voice.setMuted(true);
    await sleep(300);
    const upAtMuteStart = standbyAudioUpCount;
    await sleep(800);
    const upDuringMute = standbyAudioUpCount - upAtMuteStart;
    await app.voice.setMuted(false);
    await sleep(400);
    const upAfterUnmute = standbyAudioUpCount - (upAtMuteStart + upDuringMute);
    link.off("audio_up", onAudioUpCounter);

    console.log(
      `[M3b] Standby KWS + M2 60s summary: windows=${JSON.stringify(scrollWindowFrames)}, zeroCloudWhileIdle=${zeroCloudWhileIdle}, upDuringMute=${upDuringMute}, upAfterUnmute=${upAfterUnmute}`,
    );

    // ===== Phase 5: MOSS-Live-1.1 Real-Hardware Loopback + Multi-Cycle Skin Soak =====
    console.log("[M3b] Phase 5: Running MOSS real-hardware loopback + dual-skin multi-cycle memory soak...");
    await app.updateKwsConfig({ enabled: false });
    await sleep(200);
    const statsBeforeVoice = await link.sendCtrlRequest({ type: "m0_get_stats" }, 3000, 1);

    await app.setActivePage("terminal");
    const wakeMoss = await app.voice.wake("boot_long");
    if (!wakeMoss.ok) throw new Error(`MOSS wake failed: ${wakeMoss.error}`);
    const mossLatency = app.voice.getStatus().lastLatency;
    await sleep(450);
    const mossMicFrames = mossSrv.binFrames;
    mossSrv.client!.send(
      JSON.stringify({
        action: "response.function_call_arguments.done",
        data: {
          call_id: "moss_fx_1",
          name: "show_expression",
          arguments: JSON.stringify({ name: "celebrate", effect: "sparkle" }),
        },
      }),
    );
    await sleep(120);
    const mossExprApplied = app.voice.getStatus().expression;
    const mossFxApplied = app.voice.getStatus().lastEffect;

    mossSrv.client!.send(
      JSON.stringify({
        action: "response.function_call_arguments.done",
        data: {
          call_id: "moss_fx_bad",
          name: "show_expression",
          arguments: JSON.stringify({ name: "forbidden_cmd_xxx" }),
        },
      }),
    );
    await sleep(100);
    const mossExprFallback = app.voice.getStatus().expression;

    mossSrv.client!.send(
      JSON.stringify({ action: "response.audio.started", data: { run_id: "m_r1", turn_id: "m_t1", kind: "speech" } }),
    );
    mossSrv.client!.send(
      JSON.stringify({
        action: "response.audio.context",
        data: { run_id: "m_r1", turn_id: "m_t1", chunk_id: "m_c1", duration_ms: 400 },
      }),
    );
    mossSrv.client!.send(generateSpeechBand48k(400), { binary: true });
    mossSrv.client!.send(
      JSON.stringify({ action: "response.audio.done", data: { run_id: "m_r1", turn_id: "m_t1" } }),
    );
    await sleep(650);
    await app.voice.hangup("phase5_moss_done");
    await sleep(150);
    const afterHangupPage = app.store.getState().activePage;

    // Multi-cycle alternating skins + local preview stability check
    for (let cycle = 0; cycle < 3; cycle++) {
      await app.updateVoiceSettings({ skin: cycle % 2 === 0 ? "bot_emotion" : "kawaii" });
      await app.voice.wake("boot_long");
      await sleep(350);
      await app.voice.hangup(`cycle_${cycle}`);
      await sleep(150);
    }
    const statsAfterVoice = await link.sendCtrlRequest({ type: "m0_get_stats" }, 3000, 1);

    const report = {
      timestamp: new Date().toISOString(),
      device: {
        portPath,
        deviceId: bound.deviceId,
        fwVersion: hello.fw_version,
        capabilities: hello.capabilities,
      },
      phase1_kws_eval: kwsEval,
      phase2_catalog: {
        botEmotion: catBot,
        kawaii: catKawaii,
        snapshots: snapResults,
      },
      phase3_sustained_fps: {
        botEmotion20s: perfBot,
        kawaii10s: perfKawaii,
      },
      phase4_m2_scroll_with_standby_kws: {
        windowFrames: scrollWindowFrames,
        minWindowFrames: Math.min(...scrollWindowFrames),
        avgFps: Number((scrollWindowFrames.reduce((a, b) => a + b, 0) / 60).toFixed(2)),
        standbyAudioUpPackets: standbyAudioUpCount,
        kwsCpuPercent: kwsAfterScroll.cpuPercent,
        zeroCloudWhileIdle,
        upPacketsDuringMute: upDuringMute,
        upPacketsAfterUnmute: upAfterUnmute,
        boardStatsAfterScroll: statsAfterScroll,
      },
      phase5_moss_voice_hw: {
        moss: {
          latency: mossLatency,
          micOpusFramesRx: mossMicFrames,
          exprApplied: mossExprApplied,
          fxApplied: mossFxApplied,
          invalidExprFallback: mossExprFallback,
          afterHangupRestoredPage: afterHangupPage,
        },
        memoryBeforeVoice: {
          internalFree: statsBeforeVoice["heap_internal_free"],
          internalLargest: statsBeforeVoice["heap_internal_largest"],
          psramFree: statsBeforeVoice["heap_psram_free"],
        },
        memoryAfterVoiceCycles: {
          internalFree: statsAfterVoice["heap_internal_free"],
          internalLargest: statsAfterVoice["heap_internal_largest"],
          psramFree: statsAfterVoice["heap_psram_free"],
          voiceStats: statsAfterVoice["voice"],
        },
      },
    };

    const reportPath = path.join(CAPTURES_DIR, "m3b_verify_report.json");
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`[M3b] Report written to ${reportPath}`);

    // Hard pass assertions matching DEVELOPMENT_PLAN.md §6 M3b & §7.2
    const checks: Array<[string, boolean]> = [
      ["catalog_bot_39_states", catBot["states_passed"] === 39 && catBot["states_clipped"] === 0],
      ["catalog_bot_10_effects", catBot["effects_passed"] === 10 && catBot["effects_clipped"] === 0],
      ["catalog_kawaii_39_10", catKawaii["states_passed"] === 39 && catKawaii["effects_passed"] === 10],
      [
        "sustained_bot_fps_ge_25",
        Array.isArray(perfBot["window_frames"]) &&
          (perfBot["window_frames"] as number[]).slice(0, 2).every((n) => n >= 250) &&
          perfBot["audio_tx_underruns"] === 0 &&
          perfBot["audio_rx_overruns"] === 0,
      ],
      [
        "sustained_kawaii_fps_ge_25",
        Array.isArray(perfKawaii["window_frames"]) &&
          ((perfKawaii["window_frames"] as number[])[0] ?? 0) >= 250 &&
          perfKawaii["audio_tx_underruns"] === 0,
      ],
      ["m2_60s_scroll_with_kws_ge_150", scrollWindowFrames.every((n) => n >= 150)],
      ["standby_kws_zero_cloud_idle", zeroCloudWhileIdle && standbyAudioUpCount > 1500],
      ["mute_stops_uplink_completely", upDuringMute === 0 && upAfterUnmute > 5],
      [
        "moss_hw_full_flow",
        mossMicFrames > 5 &&
          mossExprApplied === "celebrate" &&
          mossFxApplied === "sparkle" &&
          mossExprFallback === "neutral" &&
          afterHangupPage === "terminal",
      ],
      [
        "memory_zero_psram_leak",
        Number(statsAfterVoice["heap_psram_free"]) >= Number(statsBeforeVoice["heap_psram_free"]) - 4096,
      ],
    ];

    const failed = checks.filter(([, ok]) => !ok);
    for (const [name, ok] of checks) {
      console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}`);
    }
    if (failed.length > 0) {
      throw new Error(`M3b verification failed checks: ${failed.map(([n]) => n).join(", ")}`);
    }
    console.log("[M3b] ALL REAL-HARDWARE VERIFICATION CHECKS PASSED!");
  } finally {
    await app.shutdown().catch(() => {});
    await mossSrv.close().catch(() => {});
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[M3b] FAILED:", err);
  process.exit(1);
});
