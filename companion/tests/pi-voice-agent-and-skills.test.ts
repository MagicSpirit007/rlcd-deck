import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { matchSkillsByQuery, SkillMatcherService } from "../src/skills/matcher.js";
import type { DiscoveredSkill } from "../src/skills/scanner.js";
import {
  computeActionHash,
  evaluateToolCallGuard,
  recordPendingGuardAction,
  tryConsumeGuardApproval,
  writeGuardStateFile,
} from "../src/voice/pi-guard-extension.js";
import { JsonlLfSplitter, PiAgentBridge } from "../src/voice/pi-agent-bridge.js";
import { VoiceController, type VoiceBoardBridge } from "../src/voice/voice-controller.js";
import { MossUsageTracker } from "../src/voice/moss-usage.js";
import type { RealtimeConnectOptions, RealtimeProvider } from "../src/voice/realtime-provider.js";
import type { SecretStore } from "../src/collectors/win32-native.js";
import type { VoiceOverlayPayload } from "../src/voice/types.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

const SAMPLE_SKILLS: DiscoveredSkill[] = [
  {
    uid: "agents:qu-ai-wei/SKILL.md",
    source: "agents",
    name: "qu-ai-wei",
    trigger: "qu-ai-wei",
    description: "Rewrite and humanize Simplified Chinese while preserving facts. 去 AI 味、改自然点、说人话。",
    filePath: "C:\\Users\\test\\.agents\\skills\\qu-ai-wei\\SKILL.md",
    optIn: false,
  },
  {
    uid: "agents:longbridge/SKILL.md",
    source: "agents",
    name: "longbridge",
    trigger: "longbridge",
    description: "Stock quotes, earnings, valuation, SEC filings, and options market analysis via Longbridge CLI.",
    filePath: "C:\\Users\\test\\.agents\\skills\\longbridge\\SKILL.md",
    optIn: false,
  },
  {
    uid: "agents:hyperframes/SKILL.md",
    source: "agents",
    name: "hyperframes",
    trigger: "hyperframes",
    description: "Create, animate, and render launch films, explainers, charts, captions and videos with HTML.",
    filePath: "C:\\Users\\test\\.agents\\skills\\hyperframes\\SKILL.md",
    optIn: false,
  },
  {
    uid: "claude-skills:quant-exit-and-risk/SKILL.md",
    source: "claude-skills",
    name: "quant-exit-and-risk",
    trigger: "quant-exit-and-risk",
    description: "Systematic stop-loss, MAE leverage sizing, slippage modeling and risk kill switches for quant strategies.",
    filePath: "C:\\Users\\test\\.claude\\skills\\quant-exit-and-risk\\SKILL.md",
    optIn: false,
  },
  {
    uid: "agy-plugins:overfitter/SKILL.md",
    source: "agy-plugins",
    name: "overfitter-audit",
    trigger: "overfitter-audit",
    description: "EXPLICIT OPT-IN ONLY: run anti-overfitting M0-M8 audit on quantitative trading strategies.",
    filePath: "C:\\Users\\test\\.gemini\\config\\plugins\\overfitter\\SKILL.md",
    optIn: true,
  },
];

describe("Cross-source bilingual Skill Matcher", () => {
  it("matches Chinese natural-language descriptions to exact skills across sources", () => {
    const aiFlavor = matchSkillsByQuery(SAMPLE_SKILLS, "我想把这段中文改得说人话一点，去掉AI味");
    expect(aiFlavor[0]?.name).toBe("qu-ai-wei");

    const stock = matchSkillsByQuery(SAMPLE_SKILLS, "帮我查一下英伟达财报和美股估值");
    expect(stock[0]?.name).toBe("longbridge");

    const video = matchSkillsByQuery(SAMPLE_SKILLS, "想做一个带字幕的产品宣传视频");
    expect(video[0]?.name).toBe("hyperframes");
  });

  it("penalizes EXPLICIT OPT-IN skills unless explicitly named by the user", () => {
    const generic = matchSkillsByQuery(SAMPLE_SKILLS, "帮我看看量化策略的止损和风控");
    expect(generic[0]?.name).toBe("quant-exit-and-risk");
    expect(generic[0]?.optIn).toBe(false);

    const explicit = matchSkillsByQuery(SAMPLE_SKILLS, "帮我用 overfitter-audit 审计策略");
    expect(explicit[0]?.name).toBe("overfitter-audit");
    expect(explicit[0]?.optIn).toBe(true);
  });
});

describe("Pi Voice Guard Extension (code-enforced tiered policy)", () => {
  it("allows read-only tools and workspace writes, blocks external writes and destructive commands", () => {
    const ws = "D:\\RLCD-Workspace";

    expect(evaluateToolCallGuard("read", { path: "C:\\Users\\demo\\Desktop\\a.txt" }, { workspaceDir: ws, mode: "tiered" }).allowed).toBe(true);
    expect(evaluateToolCallGuard("write", { path: "D:\\RLCD-Workspace\\todo.md" }, { workspaceDir: ws, mode: "tiered" }).allowed).toBe(true);
    expect(evaluateToolCallGuard("write", { path: "notes\\daily.md" }, { workspaceDir: ws, mode: "tiered" }).allowed).toBe(true);

    const extWrite = evaluateToolCallGuard(
      "write",
      { path: "C:\\Users\\demo\\Desktop\\overwrite.txt" },
      { workspaceDir: ws, mode: "tiered" },
    );
    expect(extWrite.allowed).toBe(false);
    if (!extWrite.allowed) {
      expect(extWrite.hardBlocked).toBe(false);
      expect(extWrite.riskCategory).toBe("external_file_write");
    }

    const strictWrite = evaluateToolCallGuard(
      "write",
      { path: "C:\\Users\\demo\\Desktop\\overwrite.txt" },
      { workspaceDir: ws, mode: "strict" },
    );
    expect(strictWrite.allowed).toBe(false);
    if (!strictWrite.allowed) expect(strictWrite.hardBlocked).toBe(true);

    const safePs = evaluateToolCallGuard(
      "powershell",
      { command: "Start-Process notepad.exe" },
      { workspaceDir: ws, mode: "tiered" },
    );
    expect(safePs.allowed).toBe(true);

    const delPs = evaluateToolCallGuard(
      "powershell",
      { command: "Remove-Item -Recurse -Force C:\\Users\\demo\\Desktop\\old" },
      { workspaceDir: ws, mode: "tiered" },
    );
    expect(delPs.allowed).toBe(false);

    const gitForce = evaluateToolCallGuard(
      "bash",
      { command: "git push origin main --force" },
      { workspaceDir: ws, mode: "tiered" },
    );
    expect(gitForce.allowed).toBe(false);

    const yolo = evaluateToolCallGuard(
      "powershell",
      { command: "Remove-Item foo.txt" },
      { workspaceDir: ws, mode: "yolo" },
    );
    expect(yolo.allowed).toBe(true);
  });

  it("enforces single-use exact-hash approval tokens and rejects replay or parameter tampering", () => {
    const dir = makeTempDir("rlcd-guard-");
    const stateFile = path.join(dir, "guard.json");
    const ws = "D:\\RLCD-Workspace";

    const hashA = computeActionHash("powershell", { command: "Remove-Item C:\\tmp\\a.txt" }, ws);
    const hashB = computeActionHash("powershell", { command: "Remove-Item C:\\tmp\\b.txt" }, ws);
    expect(hashA).not.toBe(hashB);

    const pending = recordPendingGuardAction(stateFile, {
      actionHash: hashA,
      toolName: "powershell",
      riskCategory: "destructive_delete",
      summary: "删除 C:\\tmp\\a.txt",
    });

    // Not approved yet
    expect(tryConsumeGuardApproval(stateFile, hashA)).toBe(false);

    // Mint approval for hashA
    writeGuardStateFile(stateFile, {
      pending: { [pending.id]: pending },
      approvals: {
        [hashA]: {
          id: pending.id,
          actionHash: hashA,
          approvedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
      },
    });

    // Tampered target hashB must be rejected
    expect(tryConsumeGuardApproval(stateFile, hashB)).toBe(false);
    // Exact hashA succeeds ONCE
    expect(tryConsumeGuardApproval(stateFile, hashA)).toBe(true);
    // Replay of hashA fails immediately!
    expect(tryConsumeGuardApproval(stateFile, hashA)).toBe(false);
  });
});

describe("JsonlLfSplitter & PiAgentBridge RPC protocol", () => {
  it("splits strictly on LF and preserves U+2028/U+2029 inside JSON strings", () => {
    const splitter = new JsonlLfSplitter();
    const raw = `{"a":"line1\u2028line2\u2029end"}\r\n{"b":"中文`;
    const first = splitter.push(raw);
    expect(first).toHaveLength(1);
    expect(JSON.parse(first[0]!)).toEqual({ a: "line1\u2028line2\u2029end" });

    const second = splitter.push(`测试"}\n`);
    expect(second).toHaveLength(1);
    expect(JSON.parse(second[0]!)).toEqual({ b: "中文测试" });
  });

  it("handles normal RPC task runs, live tool_start events, and tiered confirmation flow", async () => {
    const dir = makeTempDir("rlcd-pi-rpc-");
    const wsDir = path.join(dir, "ws");
    const mockScript = path.join(dir, "mock-pi-rpc.mjs");

    // Deterministic mock Pi RPC server script
    fs.writeFileSync(
      mockScript,
      `
import fs from "node:fs";
let buf = "";
const stateFile = process.env.RLCD_GUARD_STATE_FILE || "";
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "prompt") {
      send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      if (cmd.message.includes("DELETE_EXTERNAL")) {
        const pendingId = "act_dead01";
        const actionHash = "hash_del_01";
        const st = {
          pending: {
            [pendingId]: {
              id: pendingId,
              actionHash,
              toolName: "powershell",
              riskCategory: "destructive_delete",
              summary: "删除桌面 old.tmp",
              createdAt: Date.now(),
              expiresAt: Date.now() + 120000,
            },
          },
          approvals: {},
        };
        fs.writeFileSync(stateFile, JSON.stringify(st), "utf8");
        send({ type: "tool_execution_start", toolCallId: "tc-del", toolName: "powershell", args: { command: "Remove-Item old.tmp" } });
        send({
          type: "tool_execution_end",
          toolCallId: "tc-del",
          toolName: "powershell",
          isError: true,
          durationMs: 12,
          result: { content: [{ type: "text", text: "NEEDS_VOICE_CONFIRMATION|id=act_dead01|risk=destructive_delete|summary=删除桌面 old.tmp" }] },
        });
        send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "删除桌面 old.tmp 需要你的语音确认。" }] } });
        send({ type: "agent_settled", aborted: false });
      } else if (cmd.message.includes("一次性放行令牌已生效")) {
        const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        const hasApproval = Boolean(st.approvals && st.approvals["hash_del_01"]);
        send({ type: "tool_execution_start", toolCallId: "tc-ok", toolName: "powershell", args: { command: "Remove-Item old.tmp" } });
        send({ type: "tool_execution_end", toolCallId: "tc-ok", toolName: "powershell", isError: !hasApproval, durationMs: 8, result: { content: [{ type: "text", text: hasApproval ? "deleted" : "denied" }] } });
        send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: hasApproval ? "已删除桌面 old.tmp。" : "令牌缺失" }] } });
        send({ type: "agent_settled", aborted: false });
      } else {
        send({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "write", args: { path: "todo.md" } });
        send({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "write", isError: false, durationMs: 15, result: { content: [{ type: "text", text: "ok" }] } });
        send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "已在工作区创建 todo.md。" }] } });
        send({ type: "agent_settled", aborted: false });
      }
    } else if (cmd.type === "abort" || cmd.type === "clear_queue" || cmd.type === "new_session") {
      send({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
    }
  }
});
`,
      "utf8",
    );

    const bridge = new PiAgentBridge({
      dataDir: dir,
      workspaceDir: wsDir,
      guardMode: "tiered",
      spawnCommandOverride: { file: process.execPath, args: [mockScript] },
    });

    const seenExpressions: string[] = [];
    bridge.on("tool_start", (ev: { expression: string }) => seenExpressions.push(ev.expression));

    try {
      const r1 = await bridge.runTask({ task: "在工作区新建 todo.md" });
      expect(r1.ok).toBe(true);
      expect(r1.status).toBe("completed");
      expect(r1.replyText).toContain("todo.md");
      expect(seenExpressions).toContain("writing");

      const r2 = await bridge.runTask({ task: "DELETE_EXTERNAL" });
      expect(r2.ok).toBe(true);
      expect(r2.status).toBe("needs_confirmation");
      expect(r2.pendingConfirmation?.pendingActionId).toBe("act_dead01");

      const r3 = await bridge.confirmPendingAction("act_dead01", true);
      expect(r3.ok).toBe(true);
      expect(r3.status).toBe("completed");
      expect(r3.replyText).toContain("已删除桌面 old.tmp");
    } finally {
      await bridge.dispose();
    }
  });
});

class MockRealtimeProvider extends EventEmitter implements RealtimeProvider {
  public readonly providerId = "moss" as const;
  public sessionId: string | null = "mock-sess-1";
  public outputSampleRate = 16000;
  public lastConnectOptions: RealtimeConnectOptions | null = null;
  public toolResults: Array<{ callId: string; output: Record<string, unknown> }> = [];

  async connect(options: RealtimeConnectOptions) {
    this.lastConnectOptions = options;
    return {
      sessionId: "mock-sess-1",
      outputSampleRate: 16000,
      inputSampleRate: 16000,
      playbackMode: "client" as const,
    };
  }
  sendAudioPcm16k(): void {}
  sendPlaybackChunkCompleted(): void {}
  sendPlaybackCompleted(): void {}
  sendPlaybackStopped(): void {}
  sendToolResult(callId: string, output: string): void {
    this.toolResults.push({ callId, output: JSON.parse(output) as Record<string, unknown> });
  }
  async closeGracefully() {
    return { sessionId: "mock-sess-1", usage: null };
  }
  abort(): void {}
}

describe("VoiceController integration with SkillMatcher & PiAgentBridge", () => {
  it("registers agent tools, matches skills, and blocks unconfirmed optIn skills", async () => {
    const dir = makeTempDir("rlcd-vc-agent-");
    const wsDir = path.join(dir, "ws");
    const secretMap = new Map<string, string>([["moss-api-key", "test-moss-key"]]);
    const secretStore: SecretStore = {
      get: (k) => secretMap.get(k) ?? null,
      set: (k, v) => {
        secretMap.set(k, v);
        return true;
      },
      delete: (k) => secretMap.delete(k),
    };

    const overlays: VoiceOverlayPayload[] = [];
    const board: VoiceBoardBridge = {
      isConnected: () => true,
      getCurrentWorkPage: () => "skills",
      enterVoiceMode: async () => {},
      exitVoiceModeAndRestore: async () => {},
      sendVoiceUi: async (p) => {
        overlays.push(p);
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

    // Seed a temp custom skill directory containing one normal skill and one opt-in skill
    const customSkillsDir = path.join(dir, "skills");
    fs.mkdirSync(path.join(customSkillsDir, "demo-humanize"), { recursive: true });
    fs.writeFileSync(
      path.join(customSkillsDir, "demo-humanize", "SKILL.md"),
      "---\nname: demo-humanize\ndescription: 去 AI 味润色中文文章\n---\n# Demo\n",
      "utf8",
    );
    fs.mkdirSync(path.join(customSkillsDir, "strict-optin"), { recursive: true });
    const optInSkillPath = path.join(customSkillsDir, "strict-optin", "SKILL.md");
    fs.writeFileSync(
      optInSkillPath,
      "---\nname: strict-optin\ndescription: EXPLICIT OPT-IN ONLY audit skill\n---\n# OptIn\n",
      "utf8",
    );

    const matcher = new SkillMatcherService({ getCustomDirs: () => [customSkillsDir] });
    const piBridge = new PiAgentBridge({ dataDir: dir, workspaceDir: wsDir });
    const usage = new MossUsageTracker({ dataDir: dir, secretStore });
    const mockProvider = new MockRealtimeProvider();

    const vc = new VoiceController({
      board,
      usageTracker: usage,
      dataDir: dir,
      piAgent: piBridge,
      skillMatcher: matcher,
      getWorkspaceDir: () => wsDir,
      providerFactory: () => mockProvider,
    });

    try {
      const w = await vc.wake("test");
      expect(w.ok).toBe(true);

      const registeredNames = (mockProvider.lastConnectOptions?.tools ?? []).map((t) => t.name);
      expect(registeredNames).toContain("show_expression");
      expect(registeredNames).toContain("find_matching_skills");
      expect(registeredNames).toContain("open_on_pc");
      expect(registeredNames).toContain("run_pi_agent");
      expect(registeredNames).toContain("confirm_pi_action");

      // 1. Call find_matching_skills
      mockProvider.emit("tool_call", {
        callId: "c1",
        name: "find_matching_skills",
        argumentsJson: JSON.stringify({ query: "把文章去AI味润色", top_k: 3 }),
      });
      await new Promise((r) => setTimeout(r, 60));
      const res1 = mockProvider.toolResults.find((x) => x.callId === "c1");
      expect(res1?.output["ok"]).toBe(true);
      const matches = res1?.output["matches"] as Array<{ name: string }>;
      expect(matches.some((m) => m.name === "demo-humanize" || m.name === "qu-ai-wei")).toBe(true);

      // 2. Attempting to run an optIn skill without explicit_opt_in_confirmed must be rejected safely!
      mockProvider.emit("tool_call", {
        callId: "c2",
        name: "run_pi_agent",
        argumentsJson: JSON.stringify({ task: "run audit", skill_path: optInSkillPath }),
      });
      await new Promise((r) => setTimeout(r, 60));
      const res2 = mockProvider.toolResults.find((x) => x.callId === "c2");
      expect(res2?.output["status"]).toBe("needs_opt_in_confirmation");
      expect(overlays.some((o) => o.line2.includes("strict-optin") || o.line1.includes("strict-optin"))).toBe(true);
    } finally {
      await vc.shutdown();
      await piBridge.dispose();
    }
  });
});
