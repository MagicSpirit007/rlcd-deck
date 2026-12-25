import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySecretStore } from "../src/collectors/win32-native.js";
import { SkillStore } from "../src/skills/store.js";
import {
  SPEAKING_FACE_EXPRESSIONS,
  inferSpeakingExpression,
} from "../src/voice/expression-inferrer.js";
import { MossUsageTracker } from "../src/voice/moss-usage.js";
import type {
  ProviderReadyEvent,
  ProviderSessionClosedEvent,
  RealtimeConnectOptions,
  RealtimeProvider,
} from "../src/voice/realtime-provider.js";
import {
  DEFAULT_VOICE_INSTRUCTIONS,
  LEGACY_DEFAULT_VOICE_INSTRUCTIONS,
  type VoiceOverlayPayload,
} from "../src/voice/types.js";
import { VoiceController, type VoiceBoardBridge } from "../src/voice/voice-controller.js";

const ICON_MORPH_STATES = new Set([
  "thinking",
  "dictating",
  "orbit",
  "radar",
  "progress",
  "spawning",
  "loading",
  "writing",
  "sending",
  "receiving",
  "uploading",
  "alerting",
  "bouncing",
  "powering-down",
]);

class StubRealtimeProvider extends EventEmitter implements RealtimeProvider {
  public readonly providerId = "moss" as const;
  public sessionId: string | null = "stub_sess_1";
  public outputSampleRate = 16000;
  public sentToolResults: Array<{ callId: string; output: string }> = [];

  async connect(_options: RealtimeConnectOptions): Promise<ProviderReadyEvent> {
    return {
      sessionId: "stub_sess_1",
      outputSampleRate: 16000,
      inputSampleRate: 16000,
      playbackMode: "client",
    };
  }
  sendAudioPcm16k(): void {}
  sendPlaybackChunkCompleted(): void {}
  sendPlaybackCompleted(): void {}
  sendPlaybackStopped(): void {}
  sendToolResult(callId: string, output: string): void {
    this.sentToolResults.push({ callId, output });
  }
  async closeGracefully(): Promise<ProviderSessionClosedEvent | null> {
    return { sessionId: "stub_sess_1", usage: null };
  }
  abort(): void {}
}

function makeFakeBoard() {
  const overlays: VoiceOverlayPayload[] = [];
  const bridge: VoiceBoardBridge = {
    isConnected: () => true,
    getCurrentWorkPage: () => "skills",
    enterVoiceMode: async () => {},
    exitVoiceModeAndRestore: async () => {},
    sendVoiceUi: async (payload) => {
      overlays.push({ ...payload });
    },
    sendVoiceNotice: async () => {},
    startBoardVoiceAudio: async () => true,
    stopBoardVoiceAudio: async () => {},
    setBoardVoiceMute: async () => {},
    sendAudioStart: async () => {},
    sendAudioDownPacket: () => {},
    sendAudioEnd: () => {},
    sendAudioStop: async () => {},
    dropPendingAudioDown: () => {},
  };
  return { bridge, overlays };
}

describe("Speaking expression inference & VoiceController dynamic expression lifecycle", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    while (tmpDirs.length > 0) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("maps Chinese & English speech emotions accurately and never emits icon-morph states", () => {
    for (const expr of SPEAKING_FACE_EXPRESSIONS) {
      expect(ICON_MORPH_STATES.has(expr)).toBe(false);
    }

    expect(inferSpeakingExpression("哈哈，这也太好笑了吧！")).toBe("laughing");
    expect(inferSpeakingExpression("恭喜你，大功告成！")).toBe("celebrate");
    expect(inferSpeakingExpression("哇，真的吗，太让人惊喜了！")).toBe("surprised");
    expect(inferSpeakingExpression("不好意思，我刚才说错了。")).toBe("shy");
    expect(inferSpeakingExpression("真遗憾，这次没能赶上。")).toBe("sad");
    expect(inferSpeakingExpression("我有点懵，没太明白你的意思。")).toBe("confused");
    expect(inferSpeakingExpression("放心吧，包在我身上！")).toBe("proud");
    expect(inferSpeakingExpression("好嘞，那我一个一个来，你先看着哈。")).toBe("playful");
    expect(inferSpeakingExpression("咦，你是想看哪一个呢？")).toBe("curious");
    expect(inferSpeakingExpression("你好呀，很高兴见到你！")).toBe("happy");
    expect(inferSpeakingExpression("Haha that is hilarious!")).toBe("laughing");
    expect(inferSpeakingExpression("Sorry about that, my bad.")).toBe("shy");

    // Multi-sentence shift: latest clause governs active expression
    expect(inferSpeakingExpression("咦？等一下！哈哈，原来是这么回事！")).toBe("laughing");
    expect(inferSpeakingExpression("哈哈真有趣。不过你刚才问的是什么意思？")).toBe("confused");
    expect(inferSpeakingExpression("哈哈真有趣。对了，你今天想去哪里玩呢？")).toBe("curious");

    // Neutral multi-sentence speech varies smoothly across face states without icon morphs
    const s1 = inferSpeakingExpression("今天是晴天。", { turnSeed: 1 });
    const s2 = inferSpeakingExpression("今天是晴天。气温二十二度。", { turnSeed: 1 });
    expect(ICON_MORPH_STATES.has(s1)).toBe(false);
    expect(ICON_MORPH_STATES.has(s2)).toBe(false);
    expect(s1).not.toBe(s2);
  });

  it("updates expressions dynamically during speaking, protects model show_expression from VAD wipes, and avoids flashing tool state", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-expr-ctrl-"));
    tmpDirs.push(dir);
    const secrets = new MemorySecretStore();
    secrets.set("moss-api-key", "sk-test");
    const usage = new MossUsageTracker({
      dataDir: dir,
      secretStore: secrets,
      allowEnvFallback: false,
      fetchUsage: async () => ({
        statusCode: 200,
        body: { usage_status: "confirmed", usage: { total_duration_ms: 1000, audio_duration_ms: 1000 } },
      }),
    });
    const board = makeFakeBoard();
    const provider = new StubRealtimeProvider();

    const ctrl = new VoiceController({
      board: board.bridge,
      usageTracker: usage,
      dataDir: dir,
      providerFactory: () => provider,
    });

    try {
      expect((await ctrl.wake("boot_long")).ok).toBe(true);

      // Turn 1: model starts speaking without calling show_expression -> auto-expression tracks transcript!
      provider.emit("response_created", { runId: "run_1", turnId: "t1", kind: "speech" });
      provider.emit("audio_started", { runId: "run_1", turnId: "t1", kind: "speech" });
      expect(ctrl.getStatus().state).toBe("speaking");
      expect(ICON_MORPH_STATES.has(ctrl.getStatus().expression)).toBe(false);
      expect(ctrl.getStatus().expression).not.toBe("speaking");

      // First real streaming clause immediately switches expression (no 1.2s delay!)
      provider.emit("assistant_transcript", {
        text: "好嘞，那我一个一个来，你先看着哈。",
        isFinal: false,
        runId: "run_1",
        turnId: "t1",
      });
      expect(ctrl.getStatus().expression).toBe("playful");

      // Final clause shifts to laughing
      provider.emit("assistant_transcript", {
        text: "好嘞，那我一个一个来，你先看着哈。哈哈太好玩了！",
        isFinal: true,
        runId: "run_1",
        turnId: "t1",
      });
      expect(ctrl.getStatus().expression).toBe("laughing");

      // Explicit show_expression during speaking does NOT flash state="tool" and locks expression over transcript
      const statesSeen: string[] = [];
      ctrl.on("changed", () => statesSeen.push(ctrl.getStatus().state));

      provider.emit("tool_call", {
        callId: "c_expr",
        name: "show_expression",
        argumentsJson: JSON.stringify({ name: "surprised", effect: "sparkle" }),
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(statesSeen).not.toContain("tool");
      expect(ctrl.getStatus().state).toBe("speaking");
      expect(ctrl.getStatus().expression).toBe("surprised");
      expect(ctrl.getStatus().lastEffect).toBe("sparkle");

      // Spurious VAD speech_started while board is still playing MUST NOT wipe modelSelectedExpression
      provider.emit("speech_started");
      provider.emit("assistant_transcript", {
        text: "哈哈继续说",
        isFinal: true,
        runId: "run_1",
        turnId: "t1",
      });
      expect(ctrl.getStatus().expression).toBe("surprised");

      // Turn 2: new response_created clears stale assistantSubtitle from Turn 1
      provider.emit("response_created", { runId: "run_2", turnId: "t2", kind: "speech" });
      expect(ctrl.getStatus().assistantSubtitle).toBe("");
    } finally {
      await ctrl.shutdown();
    }
  });

  it("auto-upgrades legacy default voice instructions in SkillStore while preserving custom instructions", () => {
    const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-store-mig1-"));
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-store-mig2-"));
    tmpDirs.push(dir1, dir2);

    fs.writeFileSync(
      path.join(dir1, "state.json"),
      JSON.stringify({ voice: { instructions: LEGACY_DEFAULT_VOICE_INSTRUCTIONS } }),
      "utf8",
    );
    const store1 = new SkillStore(dir1);
    expect(store1.getState().voice.instructions).toBe(DEFAULT_VOICE_INSTRUCTIONS);

    fs.writeFileSync(
      path.join(dir2, "state.json"),
      JSON.stringify({ voice: { instructions: "自定义人设：保持冷静简洁。" } }),
      "utf8",
    );
    const store2 = new SkillStore(dir2);
    expect(store2.getState().voice.instructions).toBe("自定义人设：保持冷静简洁。");
  });
});
