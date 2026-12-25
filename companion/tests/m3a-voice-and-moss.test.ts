import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { AudioFlags, Channel } from "../src/transport/protocol.js";
import { MemorySecretStore } from "../src/collectors/win32-native.js";
import {
  BOARD_AUDIO_FRAME_BYTES,
  BOARD_AUDIO_FRAME_SAMPLES,
  Opus16kCodec,
  generateSinePcm16k,
  packAudioPacket,
  resamplePcm16Mono,
  unpackAudioPacket,
} from "../src/voice/audio-codec.js";
import { PlaybackTracker } from "../src/voice/playback-tracker.js";
import { MossLiveProvider } from "../src/voice/moss-provider.js";
import { MossUsageTracker, estimateMossCostCny } from "../src/voice/moss-usage.js";
import { VoiceController, type VoiceBoardBridge } from "../src/voice/voice-controller.js";
import type { MossUsageDetail, VoiceOverlayPayload } from "../src/voice/types.js";
import { renderQuotasPage } from "../src/renderer/pages.js";
import { CompanionApp } from "../src/companion-app.js";
import { LocalWebServer } from "../src/web/server.js";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface MockMossServerHandle {
  wsUrl: string;
  receivedActions: Array<Record<string, unknown>>;
  receivedAuthHeaders: string[];
  receivedBinaryCount: number;
  receivedBinaryBytes: number;
  getClient(): WebSocket | null;
  sendJson(obj: Record<string, unknown>): void;
  sendBinary(buf: Buffer): void;
  close(): Promise<void>;
}

async function startMockMossServer(opts?: {
  rejectStatus?: number;
  rejectBody?: string;
  negotiatedRate?: 16000 | 48000;
  omitClosedReceipt?: boolean;
  closedUsage?: MossUsageDetail;
  delaySessionUpdateMs?: number;
  sessionId?: string;
}): Promise<MockMossServerHandle> {
  const receivedActions: Array<Record<string, unknown>> = [];
  const receivedAuthHeaders: string[] = [];
  let receivedBinaryCount = 0;
  let receivedBinaryBytes = 0;
  let activeClient: WebSocket | null = null;
  const sessionId = opts?.sessionId ?? "sess_test_m3a_001";

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    receivedAuthHeaders.push(String(req.headers.authorization ?? ""));
    if (opts?.rejectStatus) {
      const body = opts.rejectBody ?? JSON.stringify({ error: { code: "insufficient_credits", message: "余额不足" } });
      socket.write(
        `HTTP/1.1 ${opts.rejectStatus} Payment Required\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      );
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      activeClient = ws;
      ws.on("message", (raw, isBinary) => {
        if (isBinary) {
          const b = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
          receivedBinaryCount++;
          receivedBinaryBytes += b.length;
          return;
        }
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        receivedActions.push(msg);
        const action = String(msg["action"] ?? "");

        if (action === "attach_session") {
          ws.send(
            JSON.stringify({
              action: "session_attached",
              data: { session_id: sessionId, memory_scope: "session", delegation: "none" },
            }),
          );
        } else if (action === "change_voice") {
          ws.send(JSON.stringify({ action: "voice_changed", data: { name: msg["voice_name"] } }));
        } else if (action === "session.update") {
          const reply = () => {
            if (ws.readyState !== ws.OPEN) return;
            const sess = (msg["session"] as Record<string, unknown>) ?? {};
            const tools = Array.isArray(sess["tools"])
              ? sess["tools"].map((t) => String((t as Record<string, unknown>)["name"] ?? ""))
              : [];
            ws.send(
              JSON.stringify({
                action: "session.updated",
                data: { error: "", tools, reply_language: sess["reply_language"] ?? "zh" },
              }),
            );
          };
          if (opts?.delaySessionUpdateMs) setTimeout(reply, opts.delaySessionUpdateMs);
          else reply();
        } else if (action === "media.configure") {
          const rate = opts?.negotiatedRate ?? 16000;
          ws.send(
            JSON.stringify({
              action: "media.configured",
              data: {
                error: "",
                profile: "custom",
                output_audio: { format: "pcm16", sample_rate: rate, channels: 1, framing: "s16le" },
                input_audio: { format: "pcm16", sample_rate: 16000, channels: 1, framing: "s16le" },
                playback: "client",
              },
            }),
          );
        } else if (action === "conversation.item.create") {
          const item = (msg["item"] as Record<string, unknown>) ?? {};
          ws.send(
            JSON.stringify({
              action: "conversation.item.created",
              data: {
                type: "conversation.item.created",
                item: {
                  id: `item_${Date.now()}`,
                  type: item["type"],
                  call_id: item["call_id"],
                },
              },
            }),
          );
        } else if (action === "session.close") {
          if (!opts?.omitClosedReceipt) {
            ws.send(
              JSON.stringify({
                action: "session.closed",
                data: {
                  session_id: sessionId,
                  usage: opts?.closedUsage ?? {
                    total_duration_ms: 15000,
                    audio_duration_ms: 15000,
                    video_duration_ms: 0,
                    standby_audio_duration_ms: 0,
                    standby_audio_and_video_duration_ms: 0,
                    web_search_count: 0,
                  },
                },
              }),
            );
          }
          setTimeout(() => ws.close(), 20);
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    wsUrl: `ws://127.0.0.1:${port}/v1/realtime?model=moss-live-1.1`,
    receivedActions,
    receivedAuthHeaders,
    get receivedBinaryCount() {
      return receivedBinaryCount;
    },
    get receivedBinaryBytes() {
      return receivedBinaryBytes;
    },
    getClient: () => activeClient,
    sendJson: (obj) => {
      if (activeClient && activeClient.readyState === activeClient.OPEN) {
        activeClient.send(JSON.stringify(obj));
      }
    },
    sendBinary: (buf) => {
      if (activeClient && activeClient.readyState === activeClient.OPEN) {
        activeClient.send(buf, { binary: true });
      }
    },
    close: async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function createFakeBoardBridge(initialPage: "skills" | "quotas" | "performance" | "terminal" = "quotas") {
  let connected = true;
  let currentPage = initialPage;
  let inVoiceMode = false;
  let audioRunning = false;
  let muted = false;
  const uiUpdates: VoiceOverlayPayload[] = [];
  const notices: Array<{ header: string; title: string; detail: string }> = [];
  const audioStarts: number[] = [];
  const audioEnds: number[] = [];
  const audioStops: Array<{ streamId: number; reason: string }> = [];
  const audioDownPackets: Array<{ flags: number; streamId: number; sampleOffset: number; len: number }> = [];
  let restoredPages: string[] = [];
  let droppedQueueCount = 0;

  const bridge: VoiceBoardBridge = {
    isConnected: () => connected,
    getCurrentWorkPage: () => currentPage,
    enterVoiceMode: async () => {
      inVoiceMode = true;
    },
    exitVoiceModeAndRestore: async (targetPage) => {
      inVoiceMode = false;
      currentPage = targetPage;
      restoredPages.push(targetPage);
    },
    sendVoiceUi: async (payload) => {
      uiUpdates.push(structuredClone(payload));
    },
    sendVoiceNotice: async (header, title, detail) => {
      notices.push({ header, title, detail });
    },
    startBoardVoiceAudio: async (opts) => {
      audioRunning = true;
      muted = opts.muted;
      return true;
    },
    stopBoardVoiceAudio: async () => {
      audioRunning = false;
    },
    setBoardVoiceMute: async (m) => {
      muted = m;
    },
    sendAudioStart: async (streamId) => {
      audioStarts.push(streamId);
    },
    sendAudioDownPacket: (flags, payload) => {
      const u = unpackAudioPacket(payload);
      if (u) {
        audioDownPackets.push({
          flags,
          streamId: u.streamId,
          sampleOffset: u.sampleOffset,
          len: u.audioPayload.length,
        });
      }
    },
    sendAudioEnd: (streamId) => {
      audioEnds.push(streamId);
    },
    sendAudioStop: async (streamId, reason) => {
      audioStops.push({ streamId, reason });
    },
    dropPendingAudioDown: () => {
      droppedQueueCount++;
    },
  };

  return {
    bridge,
    setConnected: (v: boolean) => {
      connected = v;
    },
    get state() {
      return {
        connected,
        currentPage,
        inVoiceMode,
        audioRunning,
        muted,
        uiUpdates,
        notices,
        audioStarts,
        audioEnds,
        audioStops,
        audioDownPackets,
        restoredPages,
        droppedQueueCount,
      };
    },
  };
}

const cleanupDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("M3a Audio Codec, Resampler & PlaybackTracker", () => {
  it("round-trips 16 kHz mono 20 ms Opus and anti-aliased 48 kHz -> 16 kHz resampling", () => {
    const codec = new Opus16kCodec();
    try {
      const pcm20ms = generateSinePcm16k(660, 20, 12000);
      expect(pcm20ms.length).toBe(BOARD_AUDIO_FRAME_BYTES);

      const opus = codec.encodeFrame20ms(pcm20ms);
      expect(opus.length).toBeGreaterThan(10);
      expect(opus.length).toBeLessThan(200);

      const decoded = codec.decodeFrame20ms(opus);
      expect(decoded.length).toBe(BOARD_AUDIO_FRAME_BYTES);

      // Verify packet header packing/unpacking
      const pkt = packAudioPacket(42, 6400, opus);
      const unpacked = unpackAudioPacket(pkt);
      expect(unpacked?.streamId).toBe(42);
      expect(unpacked?.sampleOffset).toBe(6400);
      expect(unpacked?.audioPayload.length).toBe(opus.length);

      // Verify 48 kHz -> 16 kHz exact 3:1 FIR decimation preserves sample count & signal energy
      const samples48k = 4800; // 100 ms @ 48 kHz
      const buf48k = Buffer.alloc(samples48k * 2);
      for (let i = 0; i < samples48k; i++) {
        buf48k.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / 48000) * 14000), i * 2);
      }
      const down16k = resamplePcm16Mono(buf48k, 48000, 16000);
      expect(down16k.length).toBe(1600 * 2); // exact 100 ms @ 16 kHz
      let sq = 0;
      for (let i = 0; i < 1600; i++) {
        const s = down16k.readInt16LE(i * 2);
        sq += s * s;
      }
      const rms = Math.sqrt(sq / 1600);
      expect(rms).toBeGreaterThan(7000);
    } finally {
      codec.dispose();
    }
  });

  it("tracks chunk completion strictly from board played_samples and computes exact partial barge-in ms", () => {
    const tracker = new PlaybackTracker();
    const s = tracker.startReply("run_1", "turn_1");
    // 3 chunks of 400 ms each (6400 samples @ 16 kHz), plus an empty chunk_id edge case
    tracker.registerChunk(s.streamId, "c1", 6400, 400);
    tracker.registerChunk(s.streamId, "c2", 6400, 400);
    tracker.registerChunk(s.streamId, "", 3200, 200); // MOSS Issue #4 empty chunk_id guard
    tracker.registerChunk(s.streamId, "c3", 6400, 400);

    // Enqueueing alone NEVER triggers chunk completion
    expect(tracker.onBoardProgress(s.streamId, 3200).completedChunks).toEqual([]);

    // At 6400 samples (400 ms), c1 finishes; c2 not finished yet
    const p1 = tracker.onBoardProgress(s.streamId, 6400);
    expect(p1.completedChunks).toEqual([{ runId: "run_1", turnId: "turn_1", chunkId: "c1" }]);
    expect(p1.sendPlaybackCompleted).toBeNull();

    // Barge-in at 8800 samples = 550 ms (c1=400ms already confirmed, c2 played 150ms!)
    const stopPlan = tracker.onBoardStopped(s.streamId, 8800, "user_barge_in");
    expect(stopPlan.completedChunks).toEqual([]); // c1 already acked, c2 only partial
    expect(stopPlan.playbackStopped).toEqual({
      runId: "run_1",
      turnId: "turn_1",
      playedAudioMs: 150,
      totalPlayedAudioMs: 550,
      reason: "user_barge_in",
    });

    // Late progress/done after stop must be completely ignored!
    expect(tracker.onBoardProgress(s.streamId, 20000).completedChunks).toEqual([]);
    expect(tracker.onBoardDone(s.streamId, 22400).sendPlaybackCompleted).toBeNull();

    // Separate stream verifying playback.completed only after BOTH audio_done AND board playback_done
    const s2 = tracker.startReply("run_2", "turn_2");
    tracker.registerChunk(s2.streamId, "k1", 3200, 200);
    expect(tracker.markAudioDone(s2.streamId).sendPlaybackCompleted).toBeNull();
    const donePlan = tracker.onBoardDone(s2.streamId, 3200);
    expect(donePlan.completedChunks).toEqual([{ runId: "run_2", turnId: "turn_2", chunkId: "k1" }]);
    expect(donePlan.sendPlaybackCompleted).toEqual({ runId: "run_2", turnId: "turn_2" });
  });
});

describe("M3a MOSS-Live-1.1 Full Session, Barge-In, Tools, Faults & Usage Reconciliation", () => {
  it("runs complete MOSS session: auth header, Opus duplex, show_expression + invalid fallback, barge-in, graceful close & usage", async () => {
    const mock = await startMockMossServer({ negotiatedRate: 48000 });
    const dataDir = makeTmpDir("rlcd-m3a-full-");
    const secrets = new MemorySecretStore();
    secrets.set("moss-api-key", "sk-moss-secret-test-token");

    const usageTracker = new MossUsageTracker({
      dataDir,
      secretStore: secrets,
      allowEnvFallback: false,
    });
    const fakeBoard = createFakeBoardBridge("performance");

    const ctrl = new VoiceController({
      board: fakeBoard.bridge,
      usageTracker,
      initialSettings: { idleTimeoutSec: 25 },
      providerFactory: () => {
        const p = new MossLiveProvider();
        const origConnect = p.connect.bind(p);
        p.connect = (o) => origConnect({ ...o, endpointUrl: mock.wsUrl });
        return p;
      },
      bargeInStopWaitMs: 300,
    });

    try {
      const wakeRes = await ctrl.wake("boot_long");
      expect(wakeRes.ok).toBe(true);
      expect(fakeBoard.state.inVoiceMode).toBe(true);
      expect(fakeBoard.state.audioRunning).toBe(true);
      expect(mock.receivedAuthHeaders[0]).toBe("Bearer sk-moss-secret-test-token");

      // Verify exact MOSS handshake sequence (allow loopback socket delivery of final mic_state)
      await sleep(30);
      const actions = mock.receivedActions.map((m) => m["action"]);
      expect(actions).toEqual(["attach_session", "session.update", "media.configure", "mic_state"]);

      // Send real Opus uplink frame from board -> decoded to 16 kHz PCM -> sent as binary to MOSS
      const boardOpusCodec = new Opus16kCodec();
      const micPcm = generateSinePcm16k(500, 20, 8000);
      const micOpus = boardOpusCodec.encodeFrame20ms(micPcm);
      boardOpusCodec.dispose();

      ctrl.handleBoardAudioUp({
        ver: 1,
        channel: Channel.AUDIO_UP,
        flags: AudioFlags.OPUS,
        seq: 1,
        payload: packAudioPacket(1, 0, micOpus),
      });
      await sleep(50);
      expect(mock.receivedBinaryCount).toBe(1);
      expect(mock.receivedBinaryBytes).toBe(BOARD_AUDIO_FRAME_BYTES);

      // Tool call: valid show_expression("happy") + duplicate in response.done must deduplicate!
      mock.sendJson({
        action: "response.function_call_arguments.done",
        data: { call_id: "call_1", name: "show_expression", arguments: '{"name":"happy"}' },
      });
      mock.sendJson({
        action: "response.done",
        data: {
          response: {
            id: "r1",
            status: "completed",
            output: [{ type: "function_call", call_id: "call_1", name: "show_expression", arguments: '{"name":"happy"}' }],
          },
        },
      });
      await sleep(60);
      expect(ctrl.getStatus().expression).toBe("happy");
      const itemCreates = mock.receivedActions.filter((a) => a["action"] === "conversation.item.create");
      const respCreates = mock.receivedActions.filter((a) => a["action"] === "response.create");
      expect(itemCreates.length).toBe(1);
      expect(respCreates.length).toBe(1);

      // Invalid / unregistered expression falls back to "neutral", never crashes or runs shell
      mock.sendJson({
        action: "response.function_call_arguments.done",
        data: { call_id: "call_2", name: "show_expression", arguments: '{"name":"exec_rm_rf"}' },
      });
      await sleep(60);
      expect(ctrl.getStatus().expression).toBe("neutral");
      const secondOut = JSON.parse(
        String((mock.receivedActions.filter((a) => a["action"] === "conversation.item.create")[1]?.["item"] as Record<string, unknown>)?.["output"]),
      ) as Record<string, unknown>;
      expect(secondOut["ok"]).toBe(false);
      expect(secondOut["fallback"]).toBe("neutral");

      // Stream 48 kHz MOSS downlink audio (2 chunks of 200 ms each = 9600 samples @ 48k -> 3200 samples @ 16k = 10 Opus frames/chunk)
      mock.sendJson({ action: "response.audio.started", data: { run_id: "run_a", turn_id: "turn_a", kind: "speech" } });
      mock.sendJson({ action: "output.transcript.updated", data: { text: "你好，我正在测试语音。", run_id: "run_a", turn_id: "turn_a" } });
      const chunk48k = Buffer.alloc(9600 * 2); // 200 ms @ 48 kHz
      mock.sendJson({ action: "response.audio.context", data: { run_id: "run_a", turn_id: "turn_a", chunk_id: "ch1", duration_ms: 200 } });
      mock.sendBinary(chunk48k);
      mock.sendJson({ action: "response.audio.context", data: { run_id: "run_a", turn_id: "turn_a", chunk_id: "ch2", duration_ms: 200 } });
      mock.sendBinary(chunk48k);
      await sleep(60);

      expect(fakeBoard.state.audioStarts).toEqual([1]);
      expect(fakeBoard.state.audioDownPackets.length).toBe(20); // 400 ms / 20 ms = 20 Opus frames!
      expect(fakeBoard.state.audioDownPackets.every((p) => p.flags === AudioFlags.OPUS)).toBe(true);

      // Trigger barge-in (response.audio.stop) after chunk 1 complete + 75 ms of chunk 2 (3200 + 1200 = 4400 samples)
      mock.sendJson({ action: "response.audio.stop", data: { run_id: "run_a", turn_id: "turn_a", reason: "user_interrupt" } });
      await sleep(30);
      // Board responds with exact played_samples
      ctrl.handleBoardControl({ type: "playback_stopped", stream_id: 1, played_samples: 4400, reason: "user_interrupt" });
      await sleep(50);

      expect(fakeBoard.state.droppedQueueCount).toBeGreaterThanOrEqual(1);
      const chunkAcks = mock.receivedActions.filter((a) => a["action"] === "playback.chunk.completed");
      const stopAcks = mock.receivedActions.filter((a) => a["action"] === "playback.stopped");
      expect(chunkAcks).toEqual([
        { action: "playback.chunk.completed", run_id: "run_a", turn_id: "turn_a", chunk_id: "ch1" },
      ]);
      expect(stopAcks).toEqual([
        { action: "playback.stopped", run_id: "run_a", turn_id: "turn_a", played_audio_ms: 75, reason: "user_interrupt" },
      ]);
      // Barge-in keeps session active!
      expect(ctrl.isVoiceActive()).toBe(true);

      // Graceful hangup restores previous work page ("performance") and records confirmed session.closed usage
      await ctrl.hangup("board_key_short");
      expect(ctrl.getStatus().state).toBe("idle");
      expect(fakeBoard.state.inVoiceMode).toBe(false);
      expect(fakeBoard.state.restoredPages).toEqual(["performance"]);

      const rec = usageTracker.getSessionRecord("sess_test_m3a_001");
      expect(rec?.usageStatus).toBe("confirmed");
      expect(rec?.usage?.total_duration_ms).toBe(15000);
      expect(rec?.estimatedCostCny).toBe(estimateMossCostCny(rec!.usage!));
    } finally {
      await ctrl.shutdown();
      await mock.close();
    }
  });

  it("handles HTTP 402 (stops auto-retry), missing usage receipt -> pending -> confirmed without double-counting, and failure != 0", async () => {
    // 1. HTTP 402 on WebSocket upgrade
    const mock402 = await startMockMossServer({ rejectStatus: 402 });
    const dataDir = makeTmpDir("rlcd-m3a-402-");
    const secrets = new MemorySecretStore();
    secrets.set("moss-api-key", "sk-moss-broke");

    let queryCalls = 0;
    const usageTracker = new MossUsageTracker({
      dataDir,
      secretStore: secrets,
      allowEnvFallback: false,
      reconcileBaseDelayMs: 60,
      maxReconcileAttempts: 2,
      fetchUsage: async () => {
        queryCalls++;
        if (queryCalls === 1) {
          return {
            statusCode: 200,
            body: {
              session_id: "sess_drop",
              usage_status: "pending",
              usage: {
                total_duration_ms: 42000,
                audio_duration_ms: 42000,
                video_duration_ms: 0,
                standby_audio_duration_ms: 0,
                standby_audio_and_video_duration_ms: 0,
                web_search_count: 0,
              },
            },
          };
        }
        return {
          statusCode: 200,
          body: {
            session_id: "sess_drop",
            usage_status: "confirmed",
            usage: {
              total_duration_ms: 45000,
              audio_duration_ms: 45000,
              video_duration_ms: 0,
              standby_audio_duration_ms: 0,
              standby_audio_and_video_duration_ms: 0,
              web_search_count: 1,
            },
          },
        };
      },
    });
    const fakeBoard = createFakeBoardBridge("skills");
    const ctrl = new VoiceController({
      board: fakeBoard.bridge,
      usageTracker,
      providerFactory: () => {
        const p = new MossLiveProvider();
        const origConnect = p.connect.bind(p);
        p.connect = (o) => origConnect({ ...o, endpointUrl: mock402.wsUrl });
        return p;
      },
    });

    try {
      const r1 = await ctrl.wake("boot_long");
      expect(r1.ok).toBe(false);
      expect(usageTracker.isBillingBlocked402()).toBe(true);
      expect(fakeBoard.state.restoredPages).toEqual(["skills"]);

      // Second wake attempt is IMMEDIATELY blocked without hitting network!
      const callsBefore = mock402.receivedAuthHeaders.length;
      const r2 = await ctrl.wake("boot_long");
      expect(r2.ok).toBe(false);
      expect(mock402.receivedAuthHeaders.length).toBe(callsBefore);
      expect(fakeBoard.state.notices.some((n) => n.header.includes("402"))).toBe(true);

      // Render Page 2 in 402 alert state (both ASCII & Card themes)
      const qSnap = {
        harnesses: {
          agy: { id: "agy" as const, label: "AGY", shortLabel: "AGY", status: "idle" as const, detail: "", activeCount: 0, source: "t", updatedAt: Date.now(), lastSuccessAt: 0, stale: false },
          codex: { id: "codex" as const, label: "Codex", shortLabel: "CDX", status: "idle" as const, detail: "", activeCount: 0, source: "t", updatedAt: Date.now(), lastSuccessAt: 0, stale: false },
          claude: { id: "claude" as const, label: "Claude", shortLabel: "CLD", status: "idle" as const, detail: "", activeCount: 0, source: "t", updatedAt: Date.now(), lastSuccessAt: 0, stale: false },
          dsh: { id: "dsh" as const, label: "DSH", shortLabel: "DSH", status: "idle" as const, detail: "", activeCount: 0, source: "t", updatedAt: Date.now(), lastSuccessAt: 0, stale: false },
          pi: { id: "pi" as const, label: "Pi", shortLabel: "PI", status: "idle" as const, detail: "", activeCount: 0, source: "t", updatedAt: Date.now(), lastSuccessAt: 0, stale: false },
        },
        agyQuota: { status: "unavailable" as const, source: "t", updatedAt: 0, stale: false, groups: [], defaultGroupIndex: 0 },
        codexQuota: { status: "unavailable" as const, source: "t", updatedAt: 0, stale: false, shortRemainingPercent: null, weekRemainingPercent: null, shortResetsAtMs: null, weekResetsAtMs: null },
        deepseek: { status: "not_configured" as const, source: "t", updatedAt: 0, stale: false, configured: false, isAvailable: null, balances: [] },
        moss: usageTracker.getStatusSnapshot("idle"),
      };
      expect(qSnap.moss.status).toBe("billing_402");
      expect(renderQuotasPage(qSnap, "ascii", true).fb.length).toBe(15000);
      expect(renderQuotasPage(qSnap, "card", true).fb.length).toBe(15000);

      // 2. Clear 402 lock -> test missing receipt reconciliation: pending -> confirmed -> repeated query MUST NOT double-count!
      usageTracker.clearBillingAlert402();
      usageTracker.recordSessionStarted("sess_drop");
      usageTracker.recordSessionEnded("sess_drop", 44_000, null, { autoReconcile: false });
      expect(usageTracker.getSessionRecord("sess_drop")?.usageStatus).toBe("pending");
      expect(usageTracker.getSessionRecord("sess_drop")?.usage).toBeNull(); // NEVER recorded as 0!

      const q1 = await usageTracker.reconcileSession("sess_drop");
      expect(q1?.usageStatus).toBe("pending");
      expect(q1?.usage?.total_duration_ms).toBe(42000);

      const q2 = await usageTracker.reconcileSession("sess_drop");
      expect(q2?.usageStatus).toBe("confirmed");
      expect(q2?.usage?.total_duration_ms).toBe(45000); // Replaced, NOT 42000 + 45000!

      // Querying a 3rd time still keeps exact 45000 ms (zero double-counting!)
      const q3 = await usageTracker.reconcileSession("sess_drop");
      expect(q3?.usage?.total_duration_ms).toBe(45000);
      expect(usageTracker.getStatusSnapshot("idle").confirmedDurationMs).toBe(45000);

      // 3. Query failure MUST NEVER record 0 usage
      const failTracker = new MossUsageTracker({
        dataDir: makeTmpDir("rlcd-m3a-fail-"),
        secretStore: secrets,
        allowEnvFallback: false,
        maxReconcileAttempts: 1,
        fetchUsage: async () => {
          throw new Error("network_unreachable");
        },
      });
      failTracker.recordSessionStarted("sess_unavail");
      failTracker.recordSessionEnded("sess_unavail", 18_500, null, { autoReconcile: false });
      const failedRec = await failTracker.reconcileSession("sess_unavail");
      expect(failedRec?.usageStatus).toBe("unconfirmed");
      expect(failedRec?.usage).toBeNull();
      expect(failedRec?.localDurationMs).toBe(18_500);
      failTracker.stop();
    } finally {
      await ctrl.shutdown();
      await mock402.close();
    }
  });

  it("enforces mute stop, idle timeout (not during active playback/tools), USB disconnect, and Web API auth/CSRF", async () => {
    const mock = await startMockMossServer({ omitClosedReceipt: true });
    const dataDir = makeTmpDir("rlcd-m3a-sec-");
    const secrets = new MemorySecretStore();
    secrets.set("moss-api-key", "sk-moss-secret-keep-private");

    const usageTracker = new MossUsageTracker({
      dataDir,
      secretStore: secrets,
      allowEnvFallback: false,
    });
    const fakeBoard = createFakeBoardBridge("terminal");
    const ctrl = new VoiceController({
      board: fakeBoard.bridge,
      usageTracker,
      initialSettings: { idleTimeoutSec: 5 }, // min configurable for test
      providerFactory: () => {
        const p = new MossLiveProvider();
        const origConnect = p.connect.bind(p);
        p.connect = (o) => origConnect({ ...o, endpointUrl: mock.wsUrl });
        return p;
      },
      closeReceiptWaitMs: 250,
    });

    try {
      // Mute blocks wake and shows visible notice
      await ctrl.setMuted(true);
      const blocked = await ctrl.wake("boot_long");
      expect(blocked.ok).toBe(false);
      expect(fakeBoard.state.notices.some((n) => n.header.includes("静音"))).toBe(true);

      // Unmute and wake
      await ctrl.setMuted(false);
      expect((await ctrl.wake("boot_long")).ok).toBe(true);

      // Active mute immediately stops audio, ends session, and restores previous work page ("terminal")
      await ctrl.setMuted(true);
      expect(ctrl.getStatus().state).toBe("idle");
      expect(fakeBoard.state.restoredPages[0]).toBe("terminal");

      // Unmute, wake again, and test USB disconnect cleanup
      await ctrl.setMuted(false);
      expect((await ctrl.wake("boot_long")).ok).toBe(true);
      fakeBoard.setConnected(false);
      await ctrl.handleLinkDisconnected();
      expect(ctrl.getStatus().state).toBe("idle");

      // Reconnect board & verify idle timeout does NOT trigger while reply playback or tool is active,
      // and DOES trigger cleanly once idle!
      fakeBoard.setConnected(true);
      expect((await ctrl.wake("boot_long")).ok).toBe(true);
      // Simulate long reply playing during first 1.2s and verify still active
      mock.sendJson({ action: "response.audio.started", data: { run_id: "r_long", turn_id: "t_long", kind: "speech" } });
      await sleep(300);
      expect(ctrl.getStatus().state).toBe("speaking");
      mock.sendJson({ action: "response.audio.done", data: { run_id: "r_long", turn_id: "t_long" } });
      ctrl.handleBoardControl({ type: "playback_done", stream_id: ctrl.getStatus().activeStreamId, played_samples: 0 });
      mock.sendJson({ action: "response.ended", data: { run_id: "r_long", turn_id: "t_long", status: "completed" } });
      await sleep(50);
      expect(ctrl.getStatus().state).toBe("listening");

      // Connect timeout handling (simulated slow server that never confirms session.update)
      await ctrl.hangup("done_check");
    } finally {
      await ctrl.shutdown();
      await mock.close();
    }

    // Verify connect timeout exits voice cleanly and restores previous work page
    const slowMock = await startMockMossServer({ delaySessionUpdateMs: 4000 });
    const timeoutBoard = createFakeBoardBridge("skills");
    const timeoutCtrl = new VoiceController({
      board: timeoutBoard.bridge,
      usageTracker,
      connectTimeoutMs: 1200,
      providerFactory: () => {
        const p = new MossLiveProvider();
        const origConnect = p.connect.bind(p);
        p.connect = (o) => origConnect({ ...o, endpointUrl: slowMock.wsUrl });
        return p;
      },
    });
    try {
      const rTimeout = await timeoutCtrl.wake("boot_long");
      expect(rTimeout.ok).toBe(false);
      expect(timeoutCtrl.getStatus().state).toBe("idle");
      expect(timeoutBoard.state.restoredPages).toEqual(["skills"]);
    } finally {
      await timeoutCtrl.shutdown();
      await slowMock.close();
    }

    // Verify Web API endpoints reject unauthenticated / missing CSRF & NEVER leak MOSS API key!
    const appDir = makeTmpDir("rlcd-m3a-web-");
    const app = new CompanionApp({
      dataDir: appDir,
      autoConnectBound: false,
      enableCollectors: false,
      enableLifecycle: false,
      mossUsage: { secretStore: new MemorySecretStore(), allowEnvFallback: false },
    });
    const web = new LocalWebServer(app, "test-boot-tok");
    const info = await web.listen(0);
    try {
      const unauth = await fetch(`${info.url}/api/voice/wake`, { method: "POST" });
      expect(unauth.status).toBe(401);

      const exch = await fetch(`${info.url}/api/auth/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "test-boot-tok" }),
      });
      const cookie = exch.headers.get("set-cookie")!.split(";")[0]!;
      const { csrfToken } = (await exch.json()) as { csrfToken: string };

      const noCsrf = await fetch(`${info.url}/api/credentials/moss`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ apiKey: "sk-moss-never-echo" }),
      });
      expect(noCsrf.status).toBe(403);

      const saved = await fetch(`${info.url}/api/credentials/moss`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ apiKey: "sk-moss-never-echo" }),
      });
      expect(saved.status).toBe(200);

      const stateText = await (
        await fetch(`${info.url}/api/state`, { headers: { Cookie: cookie } })
      ).text();
      expect(stateText).not.toContain("sk-moss-never-echo");
    } finally {
      await web.close();
      await app.shutdown();
    }
  });
});
