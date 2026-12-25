import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { MemorySecretStore } from "../src/collectors/win32-native.js";
import { CompanionApp } from "../src/companion-app.js";
import { AudioFlags, Channel } from "../src/transport/protocol.js";
import {
  BOARD_AUDIO_FRAME_BYTES,
  BOARD_AUDIO_FRAME_SAMPLES,
  Opus16kCodec,
  packAudioPacket,
} from "../src/voice/audio-codec.js";
import {
  KwsEngine,
  KwsLexicon,
  findDefaultKwsModelDir,
  readMonoWavPcm16,
  resolveKwsModelFiles,
} from "../src/voice/kws-engine.js";
import { MossLiveProvider } from "../src/voice/moss-provider.js";
import { MossUsageTracker } from "../src/voice/moss-usage.js";
import {
  BOT_EMOTION_10_EFFECTS,
  BOT_EMOTION_39_STATES,
  createDefaultKwsSettings,
  normalizeEffectName,
  type VoiceOverlayPayload,
} from "../src/voice/types.js";
import { VoiceController, type VoiceBoardBridge } from "../src/voice/voice-controller.js";
import { LocalWebServer } from "../src/web/server.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function listenWss(): Promise<{ wss: WebSocketServer; port: number }> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const port = (wss.address() as { port: number }).port;
  return { wss, port };
}

function makeFakeBoard() {
  let connected = true;
  let currentPage: "skills" | "quotas" | "performance" | "terminal" = "skills";
  const overlayHistory: VoiceOverlayPayload[] = [];
  const notices: Array<{ header: string; title: string; detail: string }> = [];
  const audioDownPackets: Array<{ flags: number; len: number }> = [];
  const kwsStandbyCalls: Array<{ enabled: boolean; muted: boolean }> = [];
  let inVoiceMode = false;
  let boardAudioRunning = false;
  let boardMuted = false;
  const stoppedStreams: number[] = [];

  const bridge: VoiceBoardBridge = {
    isConnected: () => connected,
    getCurrentWorkPage: () => currentPage,
    enterVoiceMode: async () => {
      inVoiceMode = true;
    },
    exitVoiceModeAndRestore: async (target) => {
      inVoiceMode = false;
      currentPage = target;
    },
    sendVoiceUi: async (payload) => {
      overlayHistory.push({ ...payload });
    },
    sendVoiceNotice: async (header, title, detail) => {
      notices.push({ header, title, detail });
    },
    startBoardVoiceAudio: async (opts) => {
      boardAudioRunning = true;
      boardMuted = opts.muted;
      return true;
    },
    stopBoardVoiceAudio: async () => {
      boardAudioRunning = false;
    },
    setBoardKwsStandby: async (opts) => {
      kwsStandbyCalls.push({ enabled: opts.enabled, muted: opts.muted });
      return true;
    },
    setBoardVoiceMute: async (muted) => {
      boardMuted = muted;
    },
    sendAudioStart: async () => {},
    sendAudioDownPacket: (flags, payload) => {
      audioDownPackets.push({ flags, len: payload.length });
    },
    sendAudioEnd: () => {},
    sendAudioStop: async (streamId) => {
      stoppedStreams.push(streamId);
    },
    dropPendingAudioDown: () => {},
  };

  return {
    bridge,
    overlayHistory,
    notices,
    audioDownPackets,
    kwsStandbyCalls,
    get inVoiceMode() {
      return inVoiceMode;
    },
    get boardAudioRunning() {
      return boardAudioRunning;
    },
    get boardMuted() {
      return boardMuted;
    },
    get currentPage() {
      return currentPage;
    },
    setPage(p: "skills" | "quotas" | "performance" | "terminal") {
      currentPage = p;
    },
    setConnected(v: boolean) {
      connected = v;
    },
    stoppedStreams,
  };
}

function httpReq(
  port: number,
  method: string,
  urlPath: string,
  opts: { headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("M3b Local KWS, 39+10 Emotion Catalog & MOSS Voice Controls", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  const HAS_LOCAL_KWS_MODEL =
    resolveKwsModelFiles(findDefaultKwsModelDir(path.resolve(process.cwd(), "var"))) !== null;

  it("1a. KWS lexicon compiles zh/en keywords and rejects OOV/empty/bad tokens (offline fixture)", () => {
    const tmpDir = makeTempDir("rlcd-m3b-lex-");
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const tokensPath = path.join(tmpDir, "tokens.txt");
    const enPhonePath = path.join(tmpDir, "en.phone");
    fs.writeFileSync(
      tokensPath,
      [
        "<blk> 0",
        "x 1", "iǎo 2", "m 3", "ò 4", "n 5", "ǐ 6", "h 7", "ǎo 8",
        "L 9", "AY1 10", "T 11", "AH1 12", "P 13", "M 14", "AO1 15", "S 16",
      ].join("\n") + "\n",
      "utf8",
    );
    fs.writeFileSync(enPhonePath, "LIGHT L AY1 T\nUP AH1 P\nMOSS M AO1 S\n", "utf8");

    const lex = new KwsLexicon(tokensPath, enPhonePath);
    const okCompile = lex.compileAll([
      { phrase: "小墨小墨" },
      { phrase: "LIGHT UP", label: "LIGHT_UP" },
      { phrase: "你好 MOSS" },
    ]);
    expect(okCompile.ok).toBe(true);
    expect(okCompile.compiled.length).toBe(3);
    expect(okCompile.compiled[1]!.tokens.join(" ")).toBe("L AY1 T AH1 P");
    expect(lex.compileAll([]).ok).toBe(false);
    expect(lex.compileAll([{ phrase: "   " }]).ok).toBe(false);
    expect(lex.compileAll([{ phrase: "HEY XYZQWERTYNOTAWORLD" }]).ok).toBe(false);
    expect(lex.compileAll([{ phrase: "小墨123" }]).ok).toBe(false);
    expect(lex.compileAll([{ phrase: "bad", customTokens: "NO_SUCH_TOK1" }]).ok).toBe(false);
  });

  it.skipIf(!HAS_LOCAL_KWS_MODEL)(
    "1. KWS lexicon compiles zh/en keywords, rejects OOV/empty/bad pronunciation, and preserves old keywords on hot-reload failure",
    () => {
    const modelDir = findDefaultKwsModelDir(path.resolve(process.cwd(), "var"));
    const files = resolveKwsModelFiles(modelDir);
    expect(files).not.toBeNull();

    const lex = new KwsLexicon(files!.tokens, files!.enPhone);
    expect(lex.tokens.size).toBeGreaterThan(200);
    expect(lex.enPhones.size).toBeGreaterThan(100_000);

    const okCompile = lex.compileAll([
      { phrase: "小墨小墨" },
      { phrase: "你好小墨" },
      { phrase: "LIGHT UP", label: "LIGHT_UP" },
      { phrase: "你好 MOSS" },
      { phrase: "女儿" },
      { phrase: "周望军" },
    ]);
    expect(okCompile.ok).toBe(true);
    expect(okCompile.compiled.length).toBe(6);
    expect(okCompile.compiled[2]!.tokens.join(" ")).toBe("L AY1 T AH1 P");
    expect(okCompile.compiled[4]!.tokens.join(" ")).toBe("n ǚ ér");
    expect(okCompile.compiled[5]!.tokens.join(" ")).toBe("zh ōu w àng j ūn");

    expect(lex.compileAll([]).ok).toBe(false);
    expect(lex.compileAll([{ phrase: "   " }]).ok).toBe(false);
    const oovRes = lex.compileAll([{ phrase: "HEY XYZQWERTYNOTAWORLD" }]);
    expect(oovRes.ok).toBe(false);
    expect(oovRes.errors[0]).toContain("en.phone");
    const symRes = lex.compileAll([{ phrase: "小墨123" }]);
    expect(symRes.ok).toBe(false);
    const badTokRes = lex.compileAll([{ phrase: "bad", customTokens: "NO_SUCH_TOK1 NO_SUCH_TOK2" }]);
    expect(badTokRes.ok).toBe(false);

    const tmpDir = makeTempDir("rlcd-m3b-kws-");
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const engine = new KwsEngine({
      dataDir: tmpDir,
      initialSettings: {
        ...createDefaultKwsSettings(),
        enabled: true,
        modelDir: files!.modelDir,
        keywords: [{ phrase: "LIGHT UP", label: "LIGHT_UP", boost: 1.5, threshold: 0.25 }],
      },
    });

    const load1 = engine.reloadConfig({});
    expect(load1.ok).toBe(true);
    expect(engine.isLoaded()).toBe(true);

    const wavEn0 = readMonoWavPcm16(path.join(files!.modelDir, "test_wavs", "en_0.wav"));
    const wavEn1 = readMonoWavPcm16(path.join(files!.modelDir, "test_wavs", "en_1.wav"));
    const wavZh0Neg = readMonoWavPcm16(path.join(files!.modelDir, "test_wavs", "zh_0.wav"));
    const wavZh3 = readMonoWavPcm16(path.join(files!.modelDir, "test_wavs", "zh_3.wav"));

    const hit1 = engine.evaluateWaveSamples(wavEn0.samples, wavEn0.sampleRate);
    expect(hit1.detections.map((d) => d.keyword)).toContain("LIGHT_UP");

    const badReload1 = engine.reloadConfig({
      keywords: [{ phrase: "SUPERFAKEOOVWORDXYZ" }],
    });
    expect(badReload1.ok).toBe(false);
    const hitAfterBad1 = engine.evaluateWaveSamples(wavEn0.samples, wavEn0.sampleRate);
    expect(hitAfterBad1.detections.map((d) => d.keyword)).toContain("LIGHT_UP");

    const badReload2 = engine.reloadConfig(
      { keywords: [{ phrase: "LOVELY CHILD" }] },
      path.join(tmpDir, "nonexistent-model-dir"),
    );
    expect(badReload2.ok).toBe(false);
    const hitAfterBad2 = engine.evaluateWaveSamples(wavEn0.samples, wavEn0.sampleRate);
    expect(hitAfterBad2.detections.map((d) => d.keyword)).toContain("LIGHT_UP");

    const goodReload = engine.reloadConfig({
      keywords: [
        { phrase: "LOVELY CHILD", label: "LOVELY_CHILD", boost: 1.5, threshold: 0.25 },
        { phrase: "文森特卡索", label: "文森特卡索", boost: 1.5, threshold: 0.25 },
      ],
    });
    expect(goodReload.ok).toBe(true);
    expect(engine.evaluateWaveSamples(wavEn1.samples, wavEn1.sampleRate).detections.map((d) => d.keyword)).toContain(
      "LOVELY_CHILD",
    );
    expect(engine.evaluateWaveSamples(wavZh3.samples, wavZh3.sampleRate).detections.map((d) => d.keyword)).toContain(
      "文森特卡索",
    );
    expect(engine.evaluateWaveSamples(wavZh0Neg.samples, wavZh0Neg.sampleRate).detections).toEqual([]);
  }, 20_000);

  it.skipIf(!HAS_LOCAL_KWS_MODEL)(
    "2. Standby KWS stays cloud-free while idle, mute blocks uplink/wake, KWS hit wakes MOSS, and BOOT long-press fallback works",
    async () => {
    const modelDir = findDefaultKwsModelDir(path.resolve(process.cwd(), "var"));
    const files = resolveKwsModelFiles(modelDir);
    expect(files).not.toBeNull();

    const tmpDir = makeTempDir("rlcd-m3b-standby-");
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    // Local mock MOSS-Live-1.1 server to verify zero cloud connection while idle
    const { wss, port } = await listenWss();
    cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));
    let serverConnections = 0;
    wss.on("connection", (ws) => {
      serverConnections += 1;
      const sid = `moss_standby_${serverConnections}`;
      ws.on("message", (raw, isBin) => {
        if (isBin) return;
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        const act = String(msg["action"] ?? "");
        if (act === "attach_session") {
          ws.send(JSON.stringify({ action: "session_attached", data: { session_id: sid } }));
        } else if (act === "session.update") {
          ws.send(JSON.stringify({ action: "session.updated", data: { error: "" } }));
        } else if (act === "media.configure") {
          ws.send(
            JSON.stringify({
              action: "media.configured",
              data: { error: "", output_audio: { sample_rate: 16000 }, playback: "client" },
            }),
          );
        } else if (act === "session.close") {
          ws.send(
            JSON.stringify({
              action: "session.closed",
              data: { session_id: sid, usage: { total_duration_ms: 400, audio_duration_ms: 400 } },
            }),
          );
          ws.close(1000);
        }
      });
    });

    const board = makeFakeBoard();
    const secrets = new MemorySecretStore();
    secrets.set("moss-api-key", "sk-moss-standby-test");
    const usage = new MossUsageTracker({
      dataDir: tmpDir,
      secretStore: secrets,
      allowEnvFallback: false,
      fetchUsage: async () => ({
        statusCode: 200,
        body: { usage_status: "confirmed", usage: { total_duration_ms: 400, audio_duration_ms: 400 } },
      }),
    });

    const vc = new VoiceController({
      board: board.bridge,
      usageTracker: usage,
      dataDir: tmpDir,
      initialSettings: {
        provider: "moss",
        kws: {
          ...createDefaultKwsSettings(),
          enabled: true,
          modelDir: files!.modelDir,
          keywords: [{ phrase: "LIGHT UP", label: "LIGHT_UP", boost: 1.5, threshold: 0.25 }],
        },
      },
      providerFactory: () => {
        const p = new MossLiveProvider();
        const orig = p.connect.bind(p);
        p.connect = (opts) => orig({ ...opts, endpointUrl: `ws://127.0.0.1:${port}/v1/realtime` });
        return p;
      },
    });
    cleanups.push(() => vc.shutdown());

    await vc.syncKwsStandby();
    expect(board.kwsStandbyCalls.at(-1)).toEqual({ enabled: true, muted: false });

    const opusEnc = new Opus16kCodec();
    cleanups.push(() => opusEnc.dispose());
    const noisePcm = Buffer.alloc(BOARD_AUDIO_FRAME_BYTES);
    for (let i = 0; i < 50; i++) {
      const encoded = opusEnc.encodeFrame20ms(noisePcm);
      vc.handleBoardAudioUp({
        version: 1,
        channel: Channel.AUDIO_UP,
        flags: AudioFlags.OPUS,
        seq: i + 1,
        payload: packAudioPacket(1, i * BOARD_AUDIO_FRAME_SAMPLES, encoded),
      });
    }
    expect(serverConnections).toBe(0);
    expect(vc.getStatus().state).toBe("idle");

    await vc.setMuted(true);
    expect(board.boardMuted).toBe(true);
    expect(board.kwsStandbyCalls.at(-1)?.enabled).toBe(false);

    const wavEn0 = readMonoWavPcm16(path.join(files!.modelDir, "test_wavs", "en_0.wav"));
    const feedWavAsOpus = () => {
      const pcmAll = Buffer.alloc(wavEn0.samples.length * 2 + 16000);
      for (let i = 0; i < wavEn0.samples.length; i++) {
        pcmAll.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(wavEn0.samples[i]! * 32767))), i * 2);
      }
      for (let off = 0, seq = 100; off + BOARD_AUDIO_FRAME_BYTES <= pcmAll.length; off += BOARD_AUDIO_FRAME_BYTES, seq++) {
        const frame = pcmAll.subarray(off, off + BOARD_AUDIO_FRAME_BYTES);
        const enc = opusEnc.encodeFrame20ms(frame);
        vc.handleBoardAudioUp({
          version: 1,
          channel: Channel.AUDIO_UP,
          flags: AudioFlags.OPUS,
          seq,
          payload: packAudioPacket(1, seq * BOARD_AUDIO_FRAME_SAMPLES, enc),
        });
      }
    };

    feedWavAsOpus();
    await new Promise((r) => setTimeout(r, 80));
    expect(serverConnections).toBe(0);
    expect(vc.getStatus().state).toBe("idle");

    await vc.setMuted(false);
    feedWavAsOpus();
    for (let i = 0; i < 20 && vc.getStatus().state === "idle"; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(serverConnections).toBe(1);
    expect(vc.getStatus().state).toBe("listening");
    expect(vc.getStatus().lastLatency?.wakeOrigin).toBe("kws");

    await vc.hangup("done");
    expect(vc.getStatus().state).toBe("idle");

    const dis = await vc.updateKwsConfig({ enabled: false });
    expect(dis.ok).toBe(true);
    const bootRes = await vc.wake("boot_long");
    expect(bootRes.ok).toBe(true);
    expect(serverConnections).toBe(2);
    expect(vc.getStatus().lastLatency?.wakeOrigin).toBe("boot_long");
    await vc.hangup("done_boot");
  }, 20_000);

  it("3. Local zero-cost 39+10 expression preview enters/exits board overlay without opening cloud connection", async () => {
    const tmpDir = makeTempDir("rlcd-m3b-preview-");
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    let providerCreated = 0;
    const board = makeFakeBoard();
    board.setPage("quotas");
    const secrets = new MemorySecretStore();
    const usage = new MossUsageTracker({ dataDir: tmpDir, secretStore: secrets, allowEnvFallback: false });

    const vc = new VoiceController({
      board: board.bridge,
      usageTracker: usage,
      dataDir: tmpDir,
      providerFactory: () => {
        providerCreated += 1;
        return new MossLiveProvider();
      },
    });
    cleanups.push(() => vc.shutdown());

    // Even with NO MOSS API key configured, local preview works at zero cloud cost!
    const ok1 = await vc.previewExpression("celebrate", "fireworks");
    expect(ok1).toBe(true);
    expect(providerCreated).toBe(0);
    expect(board.inVoiceMode).toBe(true);
    expect(vc.isVoiceActive()).toBe(true);
    expect(vc.getStatus().localPreviewActive).toBe(true);
    expect(vc.getStatus().expression).toBe("celebrate");
    expect(vc.getStatus().lastEffect).toBe("fireworks");

    // Switching skin live re-pushes overlay during local preview
    vc.updateSettings({ skin: "kawaii" });
    await new Promise((r) => setTimeout(r, 20));
    expect(board.overlayHistory.at(-1)?.skin).toBe("kawaii");

    // Hangup cleanly exits local preview and restores original page
    await vc.hangup("preview_exit");
    expect(board.inVoiceMode).toBe(false);
    expect(board.currentPage).toBe("quotas");
    expect(vc.isVoiceActive()).toBe(false);
    expect(vc.getStatus().localPreviewActive).toBe(false);
    expect(providerCreated).toBe(0);
  });

  it("4. Web API enforces auth/CSRF, rejects removed OpenAI route, saves AEC level, and validates KWS hot-reload + effect aliases", async () => {
    expect(BOT_EMOTION_39_STATES.length).toBe(39);
    expect(BOT_EMOTION_10_EFFECTS.length).toBe(10);
    expect(normalizeEffectName("burst")).toBe("fireworks");
    expect(normalizeEffectName("sonar")).toBe("ripple");
    expect(normalizeEffectName("jump")).toBe("hop");
    expect(normalizeEffectName("nonexistent")).toBeNull();

    const tmpDir = makeTempDir("rlcd-m3b-web-");
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const secrets = new MemorySecretStore();
    const app = new CompanionApp({
      dataDir: tmpDir,
      autoConnectBound: false,
      enableCollectors: false,
      enableLifecycle: false,
      mossUsage: { secretStore: secrets, allowEnvFallback: false },
    });
    const web = new LocalWebServer(app, "m3b-bootstrap-token");
    const { port } = await web.listen(0);
    cleanups.push(async () => {
      await web.close();
      await app.shutdown();
    });

    // Unauthenticated POST blocked
    expect((await httpReq(port, "POST", "/api/credentials/moss", { body: JSON.stringify({ apiKey: "sk-x" }) })).status).toBe(401);

    const ex = await httpReq(port, "POST", "/api/auth/exchange", {
      headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ token: "m3b-bootstrap-token" }),
    });
    const cookie = (ex.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
    const csrf = (JSON.parse(ex.body) as { csrfToken: string }).csrfToken;
    const authHeaders = {
      "Content-Type": "application/json",
      Origin: `http://127.0.0.1:${port}`,
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    };

    // Removed OpenAI credential route returns 404
    const oaiRemoved = await httpReq(port, "POST", "/api/credentials/openai", {
      headers: authHeaders,
      body: JSON.stringify({ apiKey: "sk-x" }),
    });
    expect(oaiRemoved.status).toBe(404);

    // Save MOSS key -> NEVER echoed in /api/state; update AEC NLP level cleanly
    const saveKey = await httpReq(port, "POST", "/api/credentials/moss", {
      headers: authHeaders,
      body: JSON.stringify({ apiKey: "sk-moss-super-secret-999" }),
    });
    expect(saveKey.status).toBe(200);
    const setVoice = await httpReq(port, "POST", "/api/voice/settings", {
      headers: authHeaders,
      body: JSON.stringify({ aecNlpLevel: 2, volumeDb: -4 }),
    });
    expect(setVoice.status).toBe(200);
    const stateRes = await httpReq(port, "GET", "/api/state", { headers: { Cookie: cookie } });
    expect(stateRes.body).not.toContain("sk-moss-super-secret-999");
    const parsedState = JSON.parse(stateRes.body) as {
      voice: { mossConfigured: boolean; provider: string; settings: { aecNlpLevel: number; volumeDb: number } };
    };
    expect(parsedState.voice.mossConfigured).toBe(true);
    expect(parsedState.voice.provider).toBe("moss");
    expect(parsedState.voice.settings.aecNlpLevel).toBe(2);
    expect(parsedState.voice.settings.volumeDb).toBe(-4);

    // Valid KWS hot-reload via Web API succeeds when optional local ONNX model is installed;
    // otherwise enabling KWS without a model cleanly returns 400.
    const modelDir = findDefaultKwsModelDir(path.resolve(process.cwd(), "var"));
    if (HAS_LOCAL_KWS_MODEL) {
      const kwsOk = await httpReq(port, "POST", "/api/voice/kws", {
        headers: authHeaders,
        body: JSON.stringify({
          enabled: true,
          modelDir,
          keywords: [{ phrase: "小墨小墨" }, { phrase: "HEY MOSS" }],
        }),
      });
      expect(kwsOk.status).toBe(200);
      const kwsBad = await httpReq(port, "POST", "/api/voice/kws", {
        headers: authHeaders,
        body: JSON.stringify({
          enabled: true,
          keywords: [{ phrase: "INVALIDOOVWORDZZZ" }],
        }),
      });
      expect(kwsBad.status).toBe(400);
      const kwsAfterBad = (JSON.parse(kwsBad.body) as { kws: { activeKeywords: Array<{ phrase: string }> } }).kws;
      expect(kwsAfterBad.activeKeywords.map((k) => k.phrase)).toEqual(["小墨小墨", "HEY MOSS"]);
    } else {
      const kwsNoModel = await httpReq(port, "POST", "/api/voice/kws", {
        headers: authHeaders,
        body: JSON.stringify({
          enabled: true,
          modelDir,
          keywords: [{ phrase: "小墨小墨" }],
        }),
      });
      expect(kwsNoModel.status).toBe(400);
    }
  });
});
