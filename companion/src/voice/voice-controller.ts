import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { AudioFlags, Channel, type DecodedFrame } from "../transport/protocol.js";
import type { WorkPageId } from "../collectors/types.js";
import {
  BOARD_AUDIO_FRAME_BYTES,
  BOARD_AUDIO_FRAME_SAMPLES,
  BOARD_AUDIO_SAMPLE_RATE,
  Opus16kCodec,
  packAudioPacket,
  resamplePcm16Mono,
  unpackAudioPacket,
} from "./audio-codec.js";
import { KwsEngine } from "./kws-engine.js";
import { inferSpeakingExpression } from "./expression-inferrer.js";
import { PlaybackTracker } from "./playback-tracker.js";
import { MossLiveProvider } from "./moss-provider.js";
import { MossUsageTracker } from "./moss-usage.js";
import type { PiAgentBridge } from "./pi-agent-bridge.js";
import type { SkillMatcherService } from "../skills/matcher.js";
import { openTargetOnPc, resolveDefaultWorkspaceDir, resolveRealPathForBoundary } from "../terminal/workspace.js";
import type {
  ProviderAudioChunkEvent,
  ProviderAudioDoneEvent,
  ProviderAudioStartedEvent,
  ProviderAudioStopEvent,
  ProviderBillingErrorEvent,
  ProviderResponseEndedEvent,
  ProviderToolCallEvent,
  ProviderTranscriptEvent,
  RealtimeProvider,
  RealtimeToolDefinition,
} from "./realtime-provider.js";
import {
  BOT_EMOTION_10_EFFECTS,
  REGISTERED_EXPRESSION_SET,
  REGISTERED_EXPRESSIONS,
  createDefaultVoiceAgentSettings,
  createDefaultVoiceSettings,
  normalizeEffectName,
  type BotEmotionEffectName,
  type KwsSettings,
  type PendingOptInSkillConfirmation,
  type RegisteredExpression,
  type VoiceAgentSettings,
  type VoiceLatencyMetrics,
  type VoiceOverlayPayload,
  type VoiceProviderId,
  type VoiceSessionStatusSnapshot,
  type VoiceSettings,
  type VoiceState,
} from "./types.js";

const MAX_WAKE_BUFFER_FRAMES = 200; // 4.0 s @ 20 ms max pre-ready wake audio buffer in RAM

export interface VoiceBoardBridge {
  isConnected(): boolean;
  getCurrentWorkPage(): WorkPageId;
  enterVoiceMode(): Promise<void>;
  exitVoiceModeAndRestore(targetPage: WorkPageId): Promise<void>;
  sendVoiceUi(payload: VoiceOverlayPayload): Promise<void>;
  sendVoiceNotice(header: string, title: string, detail: string): Promise<void>;
  startBoardVoiceAudio(opts: {
    pcmDebug?: boolean;
    volumeDb: number;
    micGainDb: number;
    refGainDb: number;
    nlpLevel: number;
    muted: boolean;
  }): Promise<boolean>;
  stopBoardVoiceAudio(): Promise<void>;
  setBoardKwsStandby?(opts: {
    enabled: boolean;
    volumeDb: number;
    micGainDb: number;
    refGainDb: number;
    nlpLevel: number;
    muted: boolean;
  }): Promise<boolean>;
  setBoardVoiceMute(muted: boolean): Promise<void>;
  sendAudioStart(streamId: number): Promise<void>;
  sendAudioDownPacket(flags: number, packetPayload: Uint8Array): void;
  sendAudioEnd(streamId: number): void;
  sendAudioStop(streamId: number, reason: string): Promise<void>;
  dropPendingAudioDown(streamId?: number): void;
}

export interface VoiceControllerOptions {
  board: VoiceBoardBridge;
  usageTracker: MossUsageTracker;
  dataDir?: string;
  kws?: KwsEngine;
  piAgent?: PiAgentBridge;
  skillMatcher?: SkillMatcherService;
  getWorkspaceDir?: () => string;
  initialSettings?: Partial<VoiceSettings>;
  providerFactory?: (provider: VoiceProviderId) => RealtimeProvider;
  connectTimeoutMs?: number;
  replyTimeoutMs?: number;
  toolTimeoutMs?: number;
  bargeInStopWaitMs?: number;
  closeReceiptWaitMs?: number;
  usePcmDownlinkDebug?: boolean;
}

function buildVoiceTools(opts: {
  agentEnabled: boolean;
  hasPiAgent: boolean;
  hasSkillMatcher: boolean;
}): RealtimeToolDefinition[] {
  const tools: RealtimeToolDefinition[] = [
    {
      name: "show_expression",
      description:
        "Instantly switch the desktop 400x300 monochrome screen facial expression (39 BotEmotionLVGL states, e.g. happy, laughing, excited, curious, surprised, confused, proud, playful, shy, sad, angry, celebrate) and/or trigger a one-shot visual effect. Fast local UI action; actively call whenever emotion changes or the user asks to show expressions.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            enum: [...REGISTERED_EXPRESSIONS],
            description: "Registered expression state name (e.g. happy, thinking, celebrate, curious, orbit, radar)",
          },
          effect: {
            type: "string",
            enum: [...BOT_EMOTION_10_EFFECTS],
            description: "Optional one-shot visual effect (fireworks, sparkle, hearts, ripple, shake, shockwave, hop, spin-cut, spin-trail, spin-down)",
          },
        },
        required: ["name"],
      },
      executionMode: "sync",
      readOnly: false,
    },
  ];

  if (!opts.agentEnabled) {
    return tools;
  }

  if (opts.hasSkillMatcher) {
    tools.push({
      name: "find_matching_skills",
      description:
        "Search ALL installed AI skills across the user's PC (~/.agents, ~/.pi, ~/.claude, ~/.codex, AGY plugins, custom dirs) from a natural-language description of what the user wants to accomplish. Returns top matching skills with name, trigger, source, summary, filePath, and optIn flag. Call this whenever the user asks which skill fits their need or describes a workflow.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "User's natural-language description of the goal or task (Chinese or English)",
          },
          top_k: {
            type: "number",
            description: "Number of top matching skills to return (1..5, default 3)",
          },
        },
        required: ["query"],
      },
      executionMode: "sync",
      readOnly: true,
    });
  }

  tools.push({
    name: "open_on_pc",
    description:
      "Quickly open a local file, folder (supports aliases like 工作区/桌面/下载/文档), http/https URL, or common desktop app (记事本/计算器/资源管理器/VS Code/终端) on the user's Windows PC.",
    parameters: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "File path, folder path/alias (e.g. '工作区', '桌面', 'D:\\RLCD-Workspace\\todo.md'), URL, or app name",
        },
        kind: {
          type: "string",
          enum: ["auto", "path", "url", "app"],
          description: "Target kind (default 'auto')",
        },
      },
      required: ["target"],
    },
    executionMode: "sync",
    readOnly: false,
  });

  if (opts.hasPiAgent) {
    tools.push(
      {
        name: "run_pi_agent",
        description:
          "Delegate a real coding/file/PC task to the local Pi Coding Agent harness (with read, find, grep, ls, powershell, edit, write tools in the D: workspace). Use this when the user asks to search/read/edit/create files, run scripts, inspect the PC, or execute a matched skill by passing its skill_path.",
        parameters: {
          type: "object",
          properties: {
            task: {
              type: "string",
              description: "Clear, self-contained task instruction for Pi to execute",
            },
            skill_path: {
              type: "string",
              description: "Optional exact SKILL.md path returned by find_matching_skills to load and follow",
            },
            explicit_opt_in_confirmed: {
              type: "boolean",
              description: "Set true ONLY when the user explicitly named and authorized an optIn skill",
            },
            reset_session: {
              type: "boolean",
              description: "Set true only if the user explicitly asks to start a fresh Pi session",
            },
          },
          required: ["task"],
        },
        executionMode: "sync",
        readOnly: false,
      },
      {
        name: "confirm_pi_action",
        description:
          "Cancel a high-risk Pi action that was blocked with status='needs_confirmation' (approve=false). Approving (approve=true) CANNOT be performed by the model and requires independent human confirmation in the authenticated local Web console.",
        parameters: {
          type: "object",
          properties: {
            pending_action_id: {
              type: "string",
              description: "Exact pending_action_id returned by run_pi_agent",
            },
            approve: {
              type: "boolean",
              description: "Must be false to cancel; true is rejected unless confirmed by the user in the local Web console",
            },
          },
          required: ["pending_action_id", "approve"],
        },
        executionMode: "sync",
        readOnly: false,
      },
    );
  }

  return tools;
}

function phaseTitle(state: VoiceState, muted: boolean): string {
  if (muted) return "已静音";
  switch (state) {
    case "waking":
      return "唤醒中…";
    case "listening":
      return "正在倾听";
    case "capturing":
      return "正在说话";
    case "thinking":
      return "思考中…";
    case "tool":
      return "执行工具";
    case "speaking":
      return "MOSS 回复";
    case "cooldown":
      return "等待继续";
    case "error":
      return "语音异常";
    default:
      return "语音待机";
  }
}

export class VoiceController extends EventEmitter {
  private readonly board: VoiceBoardBridge;
  public readonly usageTracker: MossUsageTracker;
  public readonly kws: KwsEngine;
  public readonly piAgent: PiAgentBridge | null;
  private readonly skillMatcher: SkillMatcherService | null;
  private readonly getWorkspaceDir: () => string;
  private readonly providerFactory: (provider: VoiceProviderId) => RealtimeProvider;
  private readonly connectTimeoutMs: number;
  private readonly replyTimeoutMs: number;
  private readonly toolTimeoutMs: number;
  private readonly bargeInStopWaitMs: number;
  private readonly closeReceiptWaitMs: number;
  private readonly usePcmDownlinkDebug: boolean;

  private settings: VoiceSettings;
  private state: VoiceState = "idle";
  private localPreviewMode = false;
  private activeProviderId: VoiceProviderId | null = null;
  private expression: RegisteredExpression | "muted" = "neutral";
  private modelSelectedExpression: RegisteredExpression | null = null;
  private autoExpression: RegisteredExpression | null = null;
  private autoExprFromTranscript = false;
  private lastAutoExprAtMs = 0;
  private replyTurnCount = 0;
  private lastAssistantRunId = "";
  private lastEffect: BotEmotionEffectName | null = null;
  private effectSeq = 0;
  private userSubtitle = "";
  private assistantSubtitle = "";
  private lastError?: string;
  private previousWorkPage: WorkPageId = "skills";

  private provider: RealtimeProvider | null = null;
  private codec: Opus16kCodec | null = null;
  private standbyCodec: Opus16kCodec | null = null;
  private readonly playback = new PlaybackTracker();
  private activeStreamId = 0;
  private sessionId: string | null = null;
  private sessionStartedAtMs = 0;
  private sessionEpoch = 0;
  private sessionAbort: AbortController | null = null;
  private pendingOptInSkills = new Map<string, PendingOptInSkillConfirmation>();
  private approvedOptInSkills = new Map<
    string,
    { skillPath: string; workspaceDir: string; sessionId: string; expiresAt: number }
  >();

  // Audio framing & wake buffering
  private wakeBufferPcm16k: Buffer[] = [];
  private downlinkPcmRemainder = Buffer.alloc(0);
  private downlinkSampleOffset = 0;
  private downlinkRemainderStreamId = 0;

  // Activity tracking for idle cooldown (20-30 s) & timeouts
  private userSpeaking = false;
  private replyInFlight = false;
  private boardPlaying = false;
  private activeTools = 0;
  private idleSinceMs = 0;
  private replyStartedAtMs = 0;

  private tickTimer: NodeJS.Timeout | null = null;
  private subtitlePushTimer: NodeJS.Timeout | null = null;
  private lastOverlayPushMs = 0;
  private pendingStopResolvers = new Map<number, (playedSamples: number) => void>();
  private hangupPromise: Promise<void> | null = null;
  private kwsInitPromise: Promise<void> | null = null;
  private lastLatency: VoiceLatencyMetrics | null = null;

  constructor(options: VoiceControllerOptions) {
    super();
    this.board = options.board;
    this.usageTracker = options.usageTracker;
    this.piAgent = options.piAgent ?? null;
    this.skillMatcher = options.skillMatcher ?? null;
    this.getWorkspaceDir = options.getWorkspaceDir ?? resolveDefaultWorkspaceDir;
    this.providerFactory = options.providerFactory ?? (() => new MossLiveProvider());
    this.connectTimeoutMs = Math.max(1000, options.connectTimeoutMs ?? 12_000);
    this.replyTimeoutMs = Math.max(2000, options.replyTimeoutMs ?? 30_000);
    this.toolTimeoutMs = Math.max(1000, options.toolTimeoutMs ?? 15_000);
    this.bargeInStopWaitMs = Math.max(100, options.bargeInStopWaitMs ?? 800);
    this.closeReceiptWaitMs = Math.max(200, options.closeReceiptWaitMs ?? 5000);
    this.usePcmDownlinkDebug = Boolean(options.usePcmDownlinkDebug);

    const def = createDefaultVoiceSettings();
    this.settings = {
      ...def,
      ...(options.initialSettings ?? {}),
      provider: "moss",
      kws: {
        ...def.kws,
        ...(options.initialSettings?.kws ?? {}),
      },
      agent: {
        ...createDefaultVoiceAgentSettings(),
        ...(options.initialSettings?.agent ?? {}),
      },
    };

    if (this.piAgent) {
      this.piAgent.updateConfig({
        guardMode: this.settings.agent.guardMode,
        defaultTimeoutMs: this.settings.agent.toolTimeoutSec * 1000,
        persistSession: this.settings.agent.persistSession === true,
      });
      this.piAgent.on(
        "tool_start",
        (ev: { toolName: string; summary: string; expression: RegisteredExpression }) => {
          if (!this.isVoiceActive() || this.activeTools === 0) return;
          this.state = "tool";
          this.expression = ev.expression;
          this.assistantSubtitle = `Pi[${ev.toolName}]: ${ev.summary}`;
          void this.pushOverlayToBoard();
          this.emit("changed");
        },
      );
      this.piAgent.on("audit_updated", () => this.emit("changed"));
      this.piAgent.on("status_changed", () => this.emit("changed"));
    }

    const kwsDataDir = options.dataDir ?? path.join(os.tmpdir(), "rlcd-deck-kws");
    this.kws =
      options.kws ??
      new KwsEngine({
        dataDir: kwsDataDir,
        initialSettings: this.settings.kws,
      });

    if (this.settings.kws.enabled && !this.kws.isLoaded()) {
      const initP = this.kws
        .reloadConfigAsync(this.settings.kws)
        .then(async (r) => {
          if (this.kwsInitPromise === initP) this.kwsInitPromise = null;
          if (r.ok && this.board.isConnected() && this.state === "idle") {
            await this.syncKwsStandby();
          }
        })
        .catch(() => {
          if (this.kwsInitPromise === initP) this.kwsInitPromise = null;
        });
      this.kwsInitPromise = initP;
    }
    this.kws.on("detected", () => {
      if (
        this.state === "idle" &&
        this.settings.kws.enabled &&
        !this.settings.muted &&
        this.board.isConnected()
      ) {
        void this.wake("kws");
      }
    });
    this.kws.on("changed", () => this.emit("changed"));
  }

  getSettings(): VoiceSettings {
    return structuredClone({
      ...this.settings,
      kws: this.kws.getSettings(),
    });
  }

  updateSettings(patch: Partial<VoiceSettings>): VoiceSettings {
    const next: VoiceSettings = { ...this.settings, provider: "moss" };
    if (typeof patch.model === "string" && patch.model.trim()) next.model = patch.model.trim();
    if (typeof patch.voiceName === "string") next.voiceName = patch.voiceName.trim();
    if (patch.skin === "bot_emotion" || patch.skin === "kawaii") {
      next.skin = patch.skin;
    }
    if (patch.replyLanguage === "zh" || patch.replyLanguage === "en" || patch.replyLanguage === "auto") {
      next.replyLanguage = patch.replyLanguage;
    }
    if (typeof patch.idleTimeoutSec === "number" && Number.isFinite(patch.idleTimeoutSec)) {
      next.idleTimeoutSec = Math.max(5, Math.min(60, Math.round(patch.idleTimeoutSec)));
    }
    if (typeof patch.muted === "boolean") next.muted = patch.muted;
    if (typeof patch.personaName === "string") next.personaName = patch.personaName.trim().slice(0, 32);
    if (typeof patch.instructions === "string") next.instructions = patch.instructions.trim().slice(0, 4000);
    if (patch.preferredDownlinkRate === 16000 || patch.preferredDownlinkRate === 48000) {
      next.preferredDownlinkRate = patch.preferredDownlinkRate;
    }
    if (typeof patch.maxSessionSec === "number" && Number.isFinite(patch.maxSessionSec)) {
      next.maxSessionSec = Math.max(15, Math.min(3600, Math.round(patch.maxSessionSec)));
    }
    if (typeof patch.volumeDb === "number" && Number.isFinite(patch.volumeDb)) {
      next.volumeDb = Math.max(-30, Math.min(6, patch.volumeDb));
    }
    if (typeof patch.micGainDb === "number" && Number.isFinite(patch.micGainDb)) {
      next.micGainDb = Math.max(0, Math.min(36, patch.micGainDb));
    }
    if (typeof patch.refGainDb === "number" && Number.isFinite(patch.refGainDb)) {
      next.refGainDb = Math.max(0, Math.min(24, patch.refGainDb));
    }
    if (patch.aecNlpLevel === 0 || patch.aecNlpLevel === 1 || patch.aecNlpLevel === 2) {
      next.aecNlpLevel = patch.aecNlpLevel;
    }
    if (patch.agent && typeof patch.agent === "object") {
      const a: Partial<VoiceAgentSettings> = patch.agent;
      next.agent = {
        ...next.agent,
        enabled: typeof a.enabled === "boolean" ? a.enabled : next.agent.enabled,
        guardMode:
          a.guardMode === "tiered" || a.guardMode === "strict" || a.guardMode === "yolo"
            ? a.guardMode
            : next.agent.guardMode,
        toolTimeoutSec:
          typeof a.toolTimeoutSec === "number" && Number.isFinite(a.toolTimeoutSec)
            ? Math.max(15, Math.min(180, Math.round(a.toolTimeoutSec)))
            : next.agent.toolTimeoutSec,
        persistSession:
          typeof a.persistSession === "boolean"
            ? a.persistSession
            : Boolean(next.agent.persistSession),
      };
      this.piAgent?.updateConfig({
        guardMode: next.agent.guardMode,
        defaultTimeoutMs: next.agent.toolTimeoutSec * 1000,
        persistSession: next.agent.persistSession === true,
      });
    }

    const muteChanged = next.muted !== this.settings.muted;
    const skinChanged = next.skin !== this.settings.skin;
    this.settings = next;

    if (muteChanged) {
      void this.setMuted(next.muted);
    }
    if (skinChanged && this.isVoiceActive()) {
      void this.pushOverlayToBoard();
    }
    this.emit("changed");
    return this.getSettings();
  }

  /**
   * Atomically validates & hot-reloads local Chinese/English KWS wake words.
   * On failure, preserves the existing loaded wake words intact and returns errors.
   */
  async updateKwsConfig(
    patch: Partial<KwsSettings>,
  ): Promise<{ ok: boolean; errors: string[]; settings: VoiceSettings }> {
    const res = await this.kws.reloadConfigAsync(patch);
    if (res.ok) {
      this.settings.kws = this.kws.getSettings();
      await this.syncKwsStandby();
    }
    this.emit("changed");
    return {
      ok: res.ok,
      errors: res.errors,
      settings: this.getSettings(),
    };
  }

  /**
   * Synchronizes board standby AEC Opus uplink strictly for local PC KWS when idle.
   * NEVER opens any cloud connection while idle; stops uplink immediately when muted/disabled.
   */
  async syncKwsStandby(): Promise<boolean> {
    if (this.kwsInitPromise) {
      await this.kwsInitPromise;
    }
    if (!this.board.isConnected() || !this.board.setBoardKwsStandby) return false;
    const shouldRun =
      this.settings.kws.enabled &&
      this.kws.isLoaded() &&
      !this.settings.muted;

    if (shouldRun) {
      if (!this.standbyCodec) {
        this.standbyCodec = new Opus16kCodec();
      }
    } else if (this.state === "idle") {
      this.standbyCodec?.dispose();
      this.standbyCodec = null;
    }

    if (this.state !== "idle") {
      // Active voice session manages board audio directly; standby setting still recorded on board
      return this.board
        .setBoardKwsStandby({
          enabled: shouldRun,
          volumeDb: this.settings.volumeDb,
          micGainDb: this.settings.micGainDb,
          refGainDb: this.settings.refGainDb,
          nlpLevel: this.settings.aecNlpLevel,
          muted: this.settings.muted,
        })
        .catch(() => false);
    }

    this.kws.resetStream();
    return this.board
      .setBoardKwsStandby({
        enabled: shouldRun,
        volumeDb: this.settings.volumeDb,
        micGainDb: this.settings.micGainDb,
        refGainDb: this.settings.refGainDb,
        nlpLevel: this.settings.aecNlpLevel,
        muted: this.settings.muted,
      })
      .catch(() => false);
  }

  isVoiceActive(): boolean {
    return this.state !== "idle" || this.localPreviewMode;
  }

  getStatus(): VoiceSessionStatusSnapshot {
    return {
      state: this.state,
      provider: "moss",
      skin: this.settings.skin,
      muted: this.settings.muted,
      sessionId: this.sessionId,
      expression: this.expression,
      lastEffect: this.lastEffect,
      userSubtitle: this.userSubtitle,
      assistantSubtitle: this.assistantSubtitle,
      activeStreamId: this.activeStreamId,
      activeTools: this.activeTools,
      billingAlert402: this.usageTracker.isBillingBlocked402(),
      billingAlertMessage: this.usageTracker.getBillingAlertMessage(),
      mossConfigured: this.usageTracker.isConfigured(),
      localPreviewActive: this.localPreviewMode,
      lastError: this.lastError,
      lastLatency: this.lastLatency ? { ...this.lastLatency } : null,
      kws: this.kws.getStatus(),
      agent: this.piAgent ? this.piAgent.getStatus() : null,
      pendingOptInConfirmations: this.getPendingOptInConfirmations(),
      settings: this.getSettings(),
    };
  }

  private normalizeComparePath(p: string): string {
    const real = resolveRealPathForBoundary(p);
    return process.platform === "win32" ? real.toLowerCase() : real;
  }

  private isSessionCallCurrent(epoch: number, provider: RealtimeProvider): boolean {
    return (
      this.sessionEpoch === epoch &&
      this.provider === provider &&
      this.state !== "idle" &&
      !this.settings.muted &&
      !this.hangupPromise &&
      !(this.sessionAbort?.signal.aborted ?? false)
    );
  }

  getPendingOptInConfirmations(): PendingOptInSkillConfirmation[] {
    const now = Date.now();
    const curWs = this.normalizeComparePath(this.getWorkspaceDir());
    const out: PendingOptInSkillConfirmation[] = [];
    for (const [id, item] of this.pendingOptInSkills.entries()) {
      if (
        item.expiresAt < now ||
        this.normalizeComparePath(item.workspaceDir) !== curWs ||
        (this.sessionId !== null && item.sessionId !== this.sessionId)
      ) {
        this.pendingOptInSkills.delete(id);
        continue;
      }
      out.push({ ...item });
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  invalidatePendingConfirmations(): void {
    this.pendingOptInSkills.clear();
    this.approvedOptInSkills.clear();
    this.emit("changed");
  }

  /**
   * Independent human confirmation entrypoint (called ONLY by authenticated local Web console
   * or independent physical confirmation — NEVER by model tool calls).
   */
  async confirmPendingActionByHuman(
    pendingActionId: string,
    approve: boolean,
  ): Promise<{ ok: boolean; status: string; replyText?: string; error?: string }> {
    const id = pendingActionId.trim();
    if (!id) {
      return { ok: false, status: "error", error: "缺少待确认操作 ID" };
    }

    // 1. Check pending EXPLICIT OPT-IN skill confirmations first
    const optIn = this.pendingOptInSkills.get(id);
    if (optIn) {
      this.pendingOptInSkills.delete(id);
      const now = Date.now();
      const curWs = this.normalizeComparePath(this.getWorkspaceDir());
      if (optIn.expiresAt < now) {
        this.emit("changed");
        return { ok: false, status: "error", error: "该敏感技能确认请求已过期" };
      }
      if (this.normalizeComparePath(optIn.workspaceDir) !== curWs) {
        this.emit("changed");
        return { ok: false, status: "error", error: "工作区已变更，旧确认请求已失效" };
      }
      if (this.sessionId && optIn.sessionId && optIn.sessionId !== this.sessionId) {
        this.emit("changed");
        return { ok: false, status: "error", error: "语音会话已变更，旧确认请求已失效" };
      }
      if (!approve) {
        this.emit("changed");
        return { ok: true, status: "aborted", replyText: `已取消敏感技能 ${optIn.skillName}` };
      }

      if (!this.piAgent) {
        this.emit("changed");
        return { ok: false, status: "error", error: "Pi 代理未启用" };
      }
      const key = this.normalizeComparePath(optIn.skillPath);
      this.approvedOptInSkills.set(key, {
        skillPath: optIn.skillPath,
        workspaceDir: optIn.workspaceDir,
        sessionId: optIn.sessionId,
        expiresAt: now + 60_000,
      });
      this.emit("changed");

      // Execute directly under human confirmation
      const res = await this.piAgent.runTask({
        task: optIn.task,
        skillPath: optIn.skillPath,
        timeoutMs: this.settings.agent.toolTimeoutSec * 1000,
        signal: this.sessionAbort?.signal,
      });
      this.approvedOptInSkills.delete(key);
      if (this.isVoiceActive() && !this.settings.muted) {
        this.assistantSubtitle = (res.replyText || res.error || "").slice(0, 48);
        void this.pushOverlayToBoard().catch(() => {});
      }
      this.emit("changed");
      return {
        ok: res.ok,
        status: res.status,
        replyText: res.replyText,
        error: res.error,
      };
    }

    // 2. Delegate to PiAgentBridge high-risk tool guard confirmation
    if (!this.piAgent) {
      return { ok: false, status: "error", error: "Pi 代理未启用" };
    }
    const res = await this.piAgent.confirmPendingAction(id, approve, {
      timeoutMs: this.settings.agent.toolTimeoutSec * 1000,
      expectedSessionId: this.sessionId,
      expectedWorkspaceDir: this.getWorkspaceDir(),
      signal: this.sessionAbort?.signal,
    });
    if (this.isVoiceActive() && !this.settings.muted) {
      if (res.ok && approve) {
        this.expression = "celebrate";
        this.lastEffect = "sparkle";
        this.effectSeq += 1;
      }
      this.assistantSubtitle = (res.replyText || res.error || "").slice(0, 48);
      void this.pushOverlayToBoard().catch(() => {});
    }
    this.emit("changed");
    return {
      ok: res.ok,
      status: res.status,
      replyText: res.replyText,
      error: res.error,
    };
  }

  async setMuted(muted: boolean): Promise<void> {
    this.settings.muted = muted;
    this.kws.resetStream();
    if (this.board.isConnected()) {
      await this.board.setBoardVoiceMute(muted).catch(() => {});
    }
    if (muted) {
      // Section 4.5 #1: Muting immediately stops capture uplink, clears buffers, and ends active session
      this.wakeBufferPcm16k = [];
      this.downlinkPcmRemainder = Buffer.alloc(0);
      if (this.state !== "idle") {
        await this.hangup("muted");
      } else {
        await this.syncKwsStandby();
      }
    } else {
      await this.syncKwsStandby();
    }
    this.emit("changed");
  }

  /**
   * Manual preview trigger for any of the 39 states + 10 one-shot effects.
   * Works both during an active MOSS call AND while idle (enters zero-cost local overlay preview
   * without opening any cloud connection; exit via hangup or pressing board KEY/BOOT).
   */
  async previewExpression(expressionName: string, effectName?: string): Promise<boolean> {
    if (!this.board.isConnected()) return false;
    const enteringLocalPreview = this.state === "idle" && !this.localPreviewMode;
    if (enteringLocalPreview) {
      this.previousWorkPage = this.board.getCurrentWorkPage();
      this.localPreviewMode = true;
      await this.board.enterVoiceMode();
    }
    const raw = expressionName.trim();
    if (REGISTERED_EXPRESSION_SET.has(raw)) {
      this.modelSelectedExpression = raw as RegisteredExpression;
      this.expression = this.modelSelectedExpression;
    } else {
      this.modelSelectedExpression = null;
      this.expression = "neutral";
    }
    if (effectName && effectName.trim()) {
      const normFx = normalizeEffectName(effectName);
      if (normFx) {
        this.lastEffect = normFx;
        this.effectSeq += 1;
      }
    } else {
      this.lastEffect = null;
    }
    await this.pushOverlayToBoard();
    this.emit("changed");
    return true;
  }

  /**
   * Manually interrupts current playback & active response while keeping the session open
   * (reports `playback.stopped` to MOSS-Live-1.1).
   */
  async interruptPlayback(reason = "manual_interrupt"): Promise<void> {
    if (this.state === "idle" || !this.provider) return;
    const active = this.playback.getActiveStreams()[0];
    if (!active) {
      if (this.replyInFlight) {
        this.provider.sendPlaybackStopped("", "", 0, reason, 0);
      }
      return;
    }
    await this.handleProviderAudioStop(this.provider, {
      runId: active.runId,
      turnId: active.turnId,
      reason,
    });
  }

  /**
   * Initiates a voice session from local KWS hit, manual BOOT long press, or Web console.
   * Establishes cloud connection ONLY on wake (never while idle).
   */
  async wake(origin: VoiceLatencyMetrics["wakeOrigin"] = "boot_long"): Promise<{ ok: boolean; error?: string }> {
    if (this.state !== "idle") {
      return { ok: true };
    }
    if (!this.board.isConnected()) {
      return { ok: false, error: "设备未连接，无法启动语音" };
    }

    // Section 4.3 & 4.5 #1: Muted blocks wake and visibly prompts user to unmute first
    if (this.settings.muted) {
      this.lastError = "当前已静音，请先解除静音";
      await this.board
        .sendVoiceNotice("已静音", "当前处于静音状态", "请在本地配置台解除静音后再唤醒。")
        .catch(() => {});
      this.emit("changed");
      return { ok: false, error: this.lastError };
    }

    // Section 4.5 MOSS billing rule: HTTP 402 stops automatic retries on MOSS until resolved
    if (this.usageTracker.isBillingBlocked402()) {
      this.lastError = this.usageTracker.getBillingAlertMessage() ?? "MOSS HTTP 402：余额不足或计费失败";
      await this.board
        .sendVoiceNotice("MOSS 402 告警", "计费失败或余额不足", "已停止自动重试，请充值后在配置台解除锁定。")
        .catch(() => {});
      this.emit("changed");
      return { ok: false, error: this.lastError };
    }

    const apiKey = this.usageTracker.readApiKey();
    if (!apiKey) {
      this.lastError = "未配置 MOSS API Key";
      await this.board
        .sendVoiceNotice("未配置凭证", "请先配置 MOSS API Key", "请在本地配置台输入 MOSS API Key（仅存 PC 系统凭证库）。")
        .catch(() => {});
      this.emit("changed");
      return { ok: false, error: this.lastError };
    }

    const wakeAtMs = Date.now();
    if (!this.localPreviewMode) {
      this.previousWorkPage = this.board.getCurrentWorkPage();
    }
    this.localPreviewMode = false;
    this.lastLatency = {
      wakeOrigin: origin,
      wakeAtMs,
      overlayReadyMs: null,
      providerReadyMs: null,
      firstAudioDownMs: null,
      firstSpeakerProgressMs: null,
    };

    this.state = "waking";
    this.sessionEpoch += 1;
    const wakeEpoch = this.sessionEpoch;
    this.sessionAbort?.abort("new_wake");
    this.sessionAbort = new AbortController();
    this.pendingOptInSkills.clear();
    this.approvedOptInSkills.clear();
    this.activeProviderId = "moss";
    this.expression = "waking";
    this.modelSelectedExpression = null;
    this.autoExpression = null;
    this.autoExprFromTranscript = false;
    this.lastAutoExprAtMs = 0;
    this.replyTurnCount = 0;
    this.lastAssistantRunId = "";
    this.lastEffect = "ripple";
    this.effectSeq += 1;
    this.userSubtitle = "";
    this.assistantSubtitle = "正在连接 MOSS-Live-1.1，请稍候…";
    this.lastError = undefined;
    this.sessionId = null;
    this.sessionStartedAtMs = 0;
    this.activeStreamId = 0;
    this.wakeBufferPcm16k = [];
    this.downlinkPcmRemainder = Buffer.alloc(0);
    this.downlinkSampleOffset = 0;
    this.downlinkRemainderStreamId = 0;
    this.userSpeaking = false;
    this.replyInFlight = false;
    this.boardPlaying = false;
    this.activeTools = 0;
    this.idleSinceMs = 0;
    this.replyStartedAtMs = 0;
    this.playback.reset();
    this.kws.resetStream();
    this.codec?.dispose();
    this.codec = new Opus16kCodec();
    this.emit("changed");

    const provider = this.providerFactory("moss");
    this.provider = provider;
    this.attachProviderListeners(provider);

    // Parallelize board voice overlay switch + board audio startup with cloud WebSocket handshake!
    const boardOverlayPromise = this.board.enterVoiceMode().then(async () => {
      if (this.lastLatency && this.lastLatency.overlayReadyMs === null) {
        this.lastLatency.overlayReadyMs = Date.now() - wakeAtMs;
      }
      await this.pushOverlayToBoard();
      const audioStarted = await this.board.startBoardVoiceAudio({
        pcmDebug: false,
        volumeDb: this.settings.volumeDb,
        micGainDb: this.settings.micGainDb,
        refGainDb: this.settings.refGainDb,
        nlpLevel: this.settings.aecNlpLevel,
        muted: this.settings.muted,
      });
      if (!audioStarted) {
        throw new Error("板端音频启动失败，无法采集麦克风");
      }
    });

    const providerConnectPromise = provider.connect({
      apiKey,
      model: this.settings.model,
      voiceName: this.settings.voiceName || undefined,
      replyLanguage: this.settings.replyLanguage,
      personaName: this.settings.personaName,
      instructions: this.settings.instructions,
      preferredDownlinkRate: this.settings.preferredDownlinkRate,
      tools: buildVoiceTools({
        agentEnabled: this.settings.agent.enabled,
        hasPiAgent: this.piAgent !== null,
        hasSkillMatcher: this.skillMatcher !== null,
      }),
      connectTimeoutMs: this.connectTimeoutMs,
    });

    // Attach silent catch handlers to prevent secondary unhandled rejections if one leg fails first
    void boardOverlayPromise.catch(() => {});
    void providerConnectPromise.catch(() => {});

    try {
      const [, ready] = await Promise.all([boardOverlayPromise, providerConnectPromise]);
      // Guard: user might have hung up or muted while connecting!
      if (this.provider !== provider || this.state !== "waking" || this.sessionEpoch !== wakeEpoch) {
        void provider.closeGracefully(1500).catch(() => {});
        return { ok: false, error: "会话在建连期间被中止" };
      }

      this.sessionId = ready.sessionId || `local-${Date.now()}`;
      this.sessionStartedAtMs = Date.now();
      this.piAgent?.setActiveVoiceSession(this.sessionId);
      if (this.lastLatency) {
        this.lastLatency.providerReadyMs = Date.now() - wakeAtMs;
      }
      this.usageTracker.recordSessionStarted(this.sessionId);

      // Flush bounded pre-ready wake audio buffer (Section 4.5 #2: never lose first spoken word!)
      const buffered = this.wakeBufferPcm16k;
      this.wakeBufferPcm16k = [];
      for (const pcm of buffered) {
        provider.sendAudioPcm16k(pcm);
      }

      this.state = "listening";
      this.expression = "listening";
      this.assistantSubtitle = "已连接，请直接说话…";
      this.idleSinceMs = Date.now();
      this.startWatchdogLoop();
      await this.pushOverlayToBoard();
      this.emit("changed");
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      this.wakeBufferPcm16k = [];
      if (this.isVoiceActive()) {
        this.state = "error";
        this.expression = "alerting";
        this.lastEffect = "shake";
        this.effectSeq += 1;
        this.assistantSubtitle = msg.slice(0, 96);
        await this.pushOverlayToBoard().catch(() => {});
        await this.hangup("connect_failed", true);
      }
      return { ok: false, error: msg };
    }
  }

  private attachProviderListeners(provider: RealtimeProvider): void {
    const isCurrent = () => this.provider === provider && this.state !== "idle";

    provider.on("speech_started", () => {
      if (!isCurrent()) return;
      this.userSpeaking = true;
      this.idleSinceMs = 0;
      if (!this.boardPlaying && !this.replyInFlight) {
        this.modelSelectedExpression = null;
        this.autoExpression = null;
        this.autoExprFromTranscript = false;
        this.lastAutoExprAtMs = 0;
        this.state = "capturing";
        this.expression = "listening";
        void this.pushOverlayToBoard();
      }
      this.emit("changed");
    });

    provider.on("speech_stopped", () => {
      if (!isCurrent()) return;
      this.userSpeaking = false;
      if (this.state === "capturing") {
        this.state = "thinking";
        this.expression = "thinking";
        void this.pushOverlayToBoard();
      }
      this.emit("changed");
    });

    provider.on("user_transcript", (ev: ProviderTranscriptEvent) => {
      if (!isCurrent()) return;
      this.userSubtitle = ev.text;
      this.idleSinceMs = 0;
      let phaseChanged = false;
      if (!this.boardPlaying && !this.replyInFlight && this.activeTools === 0) {
        if (ev.isFinal && (this.state === "capturing" || this.state === "listening" || this.state === "cooldown")) {
          this.userSpeaking = false;
          this.state = "thinking";
          this.modelSelectedExpression = null;
          this.expression = "thinking";
          phaseChanged = true;
        } else if (!ev.isFinal && (this.state === "listening" || this.state === "cooldown")) {
          this.userSpeaking = true;
          this.state = "capturing";
          this.modelSelectedExpression = null;
          this.expression = "listening";
          phaseChanged = true;
        }
      }
      if (phaseChanged) {
        void this.pushOverlayToBoard();
      } else {
        this.scheduleSubtitleOverlayPush(ev.isFinal);
      }
      this.emit("changed");
    });

    provider.on("response_created", (ev?: { runId?: string }) => {
      if (!isCurrent()) return;
      const runId = typeof ev?.runId === "string" ? ev.runId : "";
      if (!runId || runId !== this.lastAssistantRunId) {
        this.lastAssistantRunId = runId;
        this.assistantSubtitle = "";
        this.autoExpression = null;
        this.autoExprFromTranscript = false;
        this.lastAutoExprAtMs = 0;
        this.replyTurnCount += 1;
      }
      this.replyInFlight = true;
      this.replyStartedAtMs = Date.now();
      this.idleSinceMs = 0;
      if (this.state !== "speaking" && this.state !== "tool") {
        this.state = "thinking";
        if (!this.modelSelectedExpression) this.expression = "thinking";
        void this.pushOverlayToBoard();
      }
      this.emit("changed");
    });

    provider.on("assistant_transcript", (ev: ProviderTranscriptEvent) => {
      if (!isCurrent()) return;
      if (ev.runId && ev.runId !== this.lastAssistantRunId) {
        this.lastAssistantRunId = ev.runId;
        this.autoExpression = null;
        this.autoExprFromTranscript = false;
        this.lastAutoExprAtMs = 0;
        this.replyTurnCount += 1;
      }
      this.assistantSubtitle = ev.text;
      this.idleSinceMs = 0;

      let exprChanged = false;
      if (!this.modelSelectedExpression && ev.text.trim()) {
        const inferred = inferSpeakingExpression(ev.text, {
          userText: this.userSubtitle,
          turnSeed: this.replyTurnCount,
        });
        const now = Date.now();
        const canSwitch =
          !this.autoExprFromTranscript ||
          this.autoExpression === null ||
          ev.isFinal ||
          now - this.lastAutoExprAtMs >= 1200;
        if (canSwitch) {
          this.autoExprFromTranscript = true;
          if (inferred !== this.autoExpression || (this.state === "speaking" && this.expression !== inferred)) {
            this.autoExpression = inferred;
            this.lastAutoExprAtMs = now;
            if (this.state === "speaking") {
              this.expression = inferred;
              exprChanged = true;
            }
          }
        }
      }

      this.scheduleSubtitleOverlayPush(ev.isFinal || exprChanged);
      this.emit("changed");
    });

    provider.on("audio_started", (ev: ProviderAudioStartedEvent) => {
      if (!isCurrent()) return;
      if (ev.runId && ev.runId !== this.lastAssistantRunId) {
        this.lastAssistantRunId = ev.runId;
        this.assistantSubtitle = "";
        this.autoExpression = null;
        this.autoExprFromTranscript = false;
        this.lastAutoExprAtMs = 0;
        this.replyTurnCount += 1;
      }
      this.replyInFlight = true;
      this.boardPlaying = true;
      this.replyStartedAtMs = Date.now();
      this.idleSinceMs = 0;

      const stream = this.playback.startReply(ev.runId, ev.turnId);
      this.activeStreamId = stream.streamId;
      this.downlinkPcmRemainder = Buffer.alloc(0);
      this.downlinkSampleOffset = 0;
      this.downlinkRemainderStreamId = stream.streamId;
      void this.board.sendAudioStart(stream.streamId).catch(() => {});

      this.state = "speaking";
      if (!this.modelSelectedExpression) {
        const hasTranscript = this.assistantSubtitle.trim().length > 0;
        const initialExpr =
          this.autoExpression ??
          inferSpeakingExpression(this.assistantSubtitle, {
            userText: this.userSubtitle,
            turnSeed: this.replyTurnCount,
          });
        this.autoExpression = initialExpr;
        if (hasTranscript && !this.autoExprFromTranscript) {
          this.autoExprFromTranscript = true;
          this.lastAutoExprAtMs = Date.now();
        }
        this.expression = initialExpr;
      }
      void this.pushOverlayToBoard();
      this.emit("changed");
    });

    provider.on("audio_chunk", (ev: ProviderAudioChunkEvent) => {
      if (!isCurrent()) return;
      this.handleProviderAudioChunk(ev);
    });

    provider.on("audio_done", (ev: ProviderAudioDoneEvent) => {
      if (!isCurrent()) return;
      const stream = this.playback.getByRun(ev.runId, ev.turnId);
      if (!stream || stream.stopped) return;
      this.flushDownlinkRemainder(stream.streamId);
      const plan = this.playback.markAudioDone(stream.streamId);
      this.dispatchProgressPlan(provider, plan);
      this.board.sendAudioEnd(stream.streamId);
      if (plan.sendPlaybackCompleted) {
        this.onStreamFinishedLocally(stream.streamId);
      }
    });

    provider.on("audio_stop", (ev: ProviderAudioStopEvent) => {
      if (!isCurrent()) return;
      void this.handleProviderAudioStop(provider, ev);
    });

    provider.on("response_ended", (ev: ProviderResponseEndedEvent) => {
      if (!isCurrent()) return;
      this.replyInFlight = false;
      this.replyStartedAtMs = 0;
      if (!this.boardPlaying && this.activeTools === 0) {
        this.enterListeningOrCooldown();
      }
      this.emit("response_ended", ev);
      this.emit("changed");
    });

    provider.on("response_interrupted", (ev: ProviderResponseEndedEvent) => {
      if (!isCurrent()) return;
      this.replyInFlight = false;
      this.replyStartedAtMs = 0;
      if (ev.heardText !== undefined) {
        this.assistantSubtitle = ev.heardText;
      }
      if (!this.boardPlaying && this.activeTools === 0) {
        this.enterListeningOrCooldown();
      }
      this.emit("response_interrupted", ev);
      this.emit("changed");
    });

    provider.on("tool_call", (ev: ProviderToolCallEvent) => {
      if (!isCurrent()) return;
      void this.handleToolCall(provider, ev).catch((err) => {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.emit("changed");
      });
    });

    provider.on("billing_error_402", (ev: ProviderBillingErrorEvent) => {
      if (provider.providerId === "moss") {
        this.usageTracker.setBillingAlert402(`MOSS 402 (${ev.code}): ${ev.message}`);
      }
      this.lastError = `${provider.providerId.toUpperCase()} 402: ${ev.message}`;
      this.emit("changed");
      if (isCurrent()) {
        void this.hangup("billing_402", true);
      }
    });

    provider.on("error", (err: Error) => {
      if (!isCurrent()) return;
      this.lastError = err.message;
      this.emit("changed");
    });

    provider.on("disconnected", (info: { code: number; reason: string; graceful: boolean }) => {
      if (this.provider !== provider) return;
      if (!info.graceful && this.state !== "idle" && !this.hangupPromise) {
        this.lastError = `${provider.providerId.toUpperCase()} 连接断开 (${info.code}${info.reason ? ": " + info.reason : ""})`;
        void this.hangup("network_disconnect");
      }
    });
  }

  private handleProviderAudioChunk(ev: ProviderAudioChunkEvent): void {
    if (!this.codec || this.settings.muted) return;
    let stream = this.playback.getByRun(ev.runId, ev.turnId);
    if (!stream) {
      stream = this.playback.startReply(ev.runId, ev.turnId);
      this.activeStreamId = stream.streamId;
      this.boardPlaying = true;
      this.downlinkPcmRemainder = Buffer.alloc(0);
      this.downlinkSampleOffset = 0;
      this.downlinkRemainderStreamId = stream.streamId;
      void this.board.sendAudioStart(stream.streamId).catch(() => {});
    }
    if (stream.stopped) return;

    const pcm16k = resamplePcm16Mono(ev.pcm16, ev.sampleRate, BOARD_AUDIO_SAMPLE_RATE);
    const chunkSamples16k = pcm16k.byteLength >> 1;
    this.playback.registerChunk(stream.streamId, ev.chunkId, chunkSamples16k, ev.durationMs);

    if (this.lastLatency && this.lastLatency.firstAudioDownMs === null) {
      this.lastLatency.firstAudioDownMs = Date.now() - this.lastLatency.wakeAtMs;
    }

    if (this.downlinkRemainderStreamId !== stream.streamId) {
      this.downlinkPcmRemainder = Buffer.alloc(0);
      this.downlinkSampleOffset = 0;
      this.downlinkRemainderStreamId = stream.streamId;
    }

    const combined =
      this.downlinkPcmRemainder.length > 0
        ? Buffer.concat([this.downlinkPcmRemainder, pcm16k])
        : pcm16k;

    let offset = 0;
    while (offset + BOARD_AUDIO_FRAME_BYTES <= combined.length) {
      const slice = combined.subarray(offset, offset + BOARD_AUDIO_FRAME_BYTES);
      this.sendDownlinkFrame20ms(stream.streamId, slice);
      offset += BOARD_AUDIO_FRAME_BYTES;
    }
    this.downlinkPcmRemainder =
      offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
  }

  private flushDownlinkRemainder(streamId: number): void {
    if (this.downlinkRemainderStreamId !== streamId || this.downlinkPcmRemainder.length === 0) {
      return;
    }
    const padded = Buffer.alloc(BOARD_AUDIO_FRAME_BYTES);
    this.downlinkPcmRemainder.copy(padded, 0, 0, Math.min(this.downlinkPcmRemainder.length, BOARD_AUDIO_FRAME_BYTES));
    this.sendDownlinkFrame20ms(streamId, padded);
    this.downlinkPcmRemainder = Buffer.alloc(0);
  }

  private sendDownlinkFrame20ms(streamId: number, pcm640: Buffer): void {
    if (!this.codec || !this.board.isConnected()) return;
    const sampleOffset = this.downlinkSampleOffset;
    this.downlinkSampleOffset += BOARD_AUDIO_FRAME_SAMPLES;

    if (this.usePcmDownlinkDebug) {
      const pkt = packAudioPacket(streamId, sampleOffset, pcm640);
      this.board.sendAudioDownPacket(AudioFlags.PCM_S16LE, pkt);
      return;
    }
    const opus = this.codec.encodeFrame20ms(pcm640);
    const pkt = packAudioPacket(streamId, sampleOffset, opus);
    this.board.sendAudioDownPacket(AudioFlags.OPUS, pkt);
  }

  private async handleProviderAudioStop(
    provider: RealtimeProvider,
    ev: ProviderAudioStopEvent,
  ): Promise<void> {
    const stream = this.playback.getByRun(ev.runId, ev.turnId);
    if (!stream || stream.stopped) {
      provider.sendPlaybackStopped(ev.runId, ev.turnId, 0, ev.reason, 0);
      return;
    }

    const sid = stream.streamId;
    this.board.dropPendingAudioDown(sid);
    if (this.downlinkRemainderStreamId === sid) {
      this.downlinkPcmRemainder = Buffer.alloc(0);
    }

    const playedSamples = await this.stopBoardStreamAndWait(sid, ev.reason);
    const plan = this.playback.onBoardStopped(sid, playedSamples, ev.reason);
    for (const c of plan.completedChunks) {
      provider.sendPlaybackChunkCompleted(c.runId, c.turnId, c.chunkId);
    }
    if (plan.playbackStopped) {
      provider.sendPlaybackStopped(
        plan.playbackStopped.runId,
        plan.playbackStopped.turnId,
        plan.playbackStopped.playedAudioMs,
        plan.playbackStopped.reason,
        plan.playbackStopped.totalPlayedAudioMs,
      );
    }

    this.onStreamFinishedLocally(sid);
  }

  private stopBoardStreamAndWait(streamId: number, reason: string): Promise<number> {
    const stream = this.playback.getByStreamId(streamId);
    const fallbackPlayed = stream?.lastPlayedSamples16k ?? 0;

    if (!this.board.isConnected()) {
      return Promise.resolve(fallbackPlayed);
    }

    return new Promise<number>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingStopResolvers.has(streamId)) {
          this.pendingStopResolvers.delete(streamId);
          resolve(this.playback.getByStreamId(streamId)?.lastPlayedSamples16k ?? fallbackPlayed);
        }
      }, this.bargeInStopWaitMs);
      timer.unref?.();

      this.pendingStopResolvers.set(streamId, (playedSamples) => {
        clearTimeout(timer);
        resolve(playedSamples);
      });

      void this.board.sendAudioStop(streamId, reason).catch(() => {
        if (this.pendingStopResolvers.has(streamId)) {
          this.pendingStopResolvers.delete(streamId);
          clearTimeout(timer);
          resolve(fallbackPlayed);
        }
      });
    });
  }

  private async handleToolCall(provider: RealtimeProvider, ev: ProviderToolCallEvent): Promise<void> {
    const callEpoch = this.sessionEpoch;
    const callSignal = this.sessionAbort?.signal;
    const toolAbort = new AbortController();
    const forwardAbort = () => toolAbort.abort(callSignal?.reason ?? "session_ended");
    callSignal?.addEventListener("abort", forwardAbort, { once: true });

    let timedOut = false;
    let settled = false;
    const isStillActive = () =>
      !timedOut && !settled && this.isSessionCallCurrent(callEpoch, provider);

    const sendToolResultOnce = (payload: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      if (this.isSessionCallCurrent(callEpoch, provider)) {
        provider.sendToolResult(ev.callId, JSON.stringify(payload));
      }
    };

    if (!isStillActive()) {
      callSignal?.removeEventListener("abort", forwardAbort);
      return;
    }

    const isInstantExpressionTool = ev.name === "show_expression";
    this.activeTools += 1;
    this.idleSinceMs = 0;
    if (!isInstantExpressionTool) {
      this.state = "tool";
      void this.pushOverlayToBoard();
    }
    this.emit("changed");

    const effectiveTimeoutMs =
      ev.name === "run_pi_agent"
        ? Math.max(this.toolTimeoutMs, this.settings.agent.toolTimeoutSec * 1000)
        : this.toolTimeoutMs;

    let toolDeadline: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<void>((resolve) => {
      toolDeadline = setTimeout(() => {
        timedOut = true;
        toolAbort.abort("tool_timeout");
        if (ev.name === "run_pi_agent" && this.piAgent) {
          void this.piAgent.abortCurrentRun().catch(() => {});
        }
        if (this.isSessionCallCurrent(callEpoch, provider)) {
          this.expression = "confused";
          this.assistantSubtitle = `工具 ${ev.name} 执行超时`;
          void this.pushOverlayToBoard();
          sendToolResultOnce({
            ok: false,
            status: "timeout",
            error: `工具 ${ev.name} 执行超时 (${Math.round(effectiveTimeoutMs / 1000)}s)`,
          });
        }
        resolve();
      }, effectiveTimeoutMs);
      toolDeadline.unref?.();
    });

    const executeTool = async (): Promise<void> => {
      let outputObj: Record<string, unknown>;
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(ev.argumentsJson || "{}") as Record<string, unknown>;
      } catch {
        parsed = {};
      }

      if (ev.name === "show_expression") {
        const rawName = typeof parsed["name"] === "string" ? parsed["name"].trim() : "";
        const rawEffect = typeof parsed["effect"] === "string" ? parsed["effect"].trim() : "";
        const normalizedFx = rawEffect ? normalizeEffectName(rawEffect) : null;

        if (REGISTERED_EXPRESSION_SET.has(rawName)) {
          this.modelSelectedExpression = rawName as RegisteredExpression;
          this.expression = this.modelSelectedExpression;
          if (normalizedFx) {
            this.lastEffect = normalizedFx;
            this.effectSeq += 1;
          }
          outputObj = {
            ok: true,
            applied: this.expression,
            effect: normalizedFx ?? undefined,
          };
        } else if (!rawName && normalizedFx) {
          this.lastEffect = normalizedFx;
          this.effectSeq += 1;
          outputObj = { ok: true, applied: this.expression, effect: normalizedFx };
        } else {
          // Section 4.5 #3: Unregistered expression name falls back to default, NEVER triggers terminal ops
          this.modelSelectedExpression = null;
          this.expression = "neutral";
          outputObj = {
            ok: false,
            fallback: "neutral",
            reason: "unregistered_expression",
            allowed: [...REGISTERED_EXPRESSIONS],
            allowedEffects: [...BOT_EMOTION_10_EFFECTS],
          };
        }
        if (isStillActive()) {
          await this.pushOverlayToBoard().catch(() => {});
        }
      } else if (ev.name === "find_matching_skills" && this.settings.agent.enabled && this.skillMatcher) {
        const query = typeof parsed["query"] === "string" ? parsed["query"].trim() : "";
        const topK = typeof parsed["top_k"] === "number" ? parsed["top_k"] : 3;
        this.expression = "searching";
        this.assistantSubtitle = `检索技能: ${query.slice(0, 28)}`;
        await this.pushOverlayToBoard().catch(() => {});
        if (!isStillActive() || !this.settings.agent.enabled) return;

        const matched = this.skillMatcher.match(query, topK);
        if (!isStillActive()) return;
        const top1 = matched.matches[0];
        if (top1) {
          this.expression = "curious";
          this.lastEffect = "sparkle";
          this.effectSeq += 1;
          this.assistantSubtitle = `推荐 Skill: ${top1.trigger} (${top1.source})`;
        } else {
          this.expression = "confused";
          this.assistantSubtitle = "未匹配到现成 Skill，可直接交由 Pi 处理";
        }
        await this.pushOverlayToBoard().catch(() => {});
        outputObj = {
          ok: true,
          total_scanned: matched.totalScanned,
          matches: matched.matches.map((m) => ({
            name: m.name,
            trigger: m.trigger,
            source: m.source,
            summary: m.summary,
            filePath: m.filePath,
            optIn: m.optIn,
            reasons: m.reasons,
          })),
        };
      } else if (ev.name === "open_on_pc" && this.settings.agent.enabled) {
        const target = typeof parsed["target"] === "string" ? parsed["target"].trim() : "";
        const rawKind = typeof parsed["kind"] === "string" ? parsed["kind"] : "auto";
        const kind =
          rawKind === "path" || rawKind === "url" || rawKind === "app" ? rawKind : "auto";
        this.expression = "sending";
        this.assistantSubtitle = `正在打开: ${target.slice(0, 30)}`;
        await this.pushOverlayToBoard().catch(() => {});
        if (!isStillActive() || !this.settings.agent.enabled) return;

        const opened = await openTargetOnPc(target, this.getWorkspaceDir(), kind, {
          guardMode: this.settings.agent.guardMode,
        });
        if (!isStillActive()) return;
        if (opened.ok) {
          this.expression = "happy";
          this.lastEffect = "sparkle";
          this.effectSeq += 1;
          this.assistantSubtitle = `已打开: ${opened.label ?? opened.resolved}`;
        } else {
          this.expression = "confused";
          this.assistantSubtitle = opened.error ?? "打开失败";
        }
        await this.pushOverlayToBoard().catch(() => {});
        outputObj = { ...opened };
      } else if (ev.name === "run_pi_agent" && this.settings.agent.enabled && this.piAgent) {
        const task = typeof parsed["task"] === "string" ? parsed["task"].trim() : "";
        const rawSkillPath = typeof parsed["skill_path"] === "string" ? parsed["skill_path"].trim() : "";
        const resetSession = parsed["reset_session"] === true;

        let validatedSkillPath: string | undefined;
        if (rawSkillPath && this.skillMatcher) {
          const catalog = this.skillMatcher.getCatalog(false);
          const normReq = path.resolve(rawSkillPath).toLowerCase();
          const matchedSkill = catalog.find(
            (s) => path.resolve(s.filePath).toLowerCase() === normReq,
          );
          if (!matchedSkill) {
            outputObj = {
              ok: false,
              error: `skill_path 未在已扫描的 Skill 清单中找到，请先调用 find_matching_skills`,
            };
            if (isStillActive()) sendToolResultOnce(outputObj);
            return;
          }
          if (matchedSkill.optIn) {
            // NEVER trust model-supplied explicit_opt_in_confirmed!
            // Require an independent human-approved single-use opt-in grant bound to session + workspace + skill.
            const key = this.normalizeComparePath(matchedSkill.filePath);
            const grant = this.approvedOptInSkills.get(key);
            const curWs = this.normalizeComparePath(this.getWorkspaceDir());
            const grantValid =
              grant !== undefined &&
              grant.expiresAt >= Date.now() &&
              this.normalizeComparePath(grant.workspaceDir) === curWs &&
              grant.sessionId === (this.sessionId ?? "");
            if (grantValid) {
              this.approvedOptInSkills.delete(key);
            } else {
              const pendingId = `optin_${crypto.randomBytes(3).toString("hex")}`;
              const now = Date.now();
              this.pendingOptInSkills.set(pendingId, {
                id: pendingId,
                skillName: matchedSkill.name,
                skillPath: matchedSkill.filePath,
                task,
                workspaceDir: this.getWorkspaceDir(),
                sessionId: this.sessionId ?? "",
                createdAt: now,
                expiresAt: now + 120_000,
              });
              this.expression = "curious";
              this.assistantSubtitle = `敏感技能 ${matchedSkill.name} 需在本地配置台确认`;
              this.emit("changed");
              await this.pushOverlayToBoard().catch(() => {});
              outputObj = {
                ok: false,
                status: "needs_opt_in_confirmation",
                pending_action_id: pendingId,
                skill: matchedSkill.name,
                message: `技能 ${matchedSkill.name} 标记为 EXPLICIT OPT-IN，模型不可自行确认，请引导用户在本地配置台点击确认授权。`,
              };
              if (isStillActive()) sendToolResultOnce(outputObj);
              return;
            }
          }
          validatedSkillPath = matchedSkill.filePath;
        }

        this.expression = "working";
        this.assistantSubtitle = `Pi 执行中: ${task.slice(0, 30)}`;
        await this.pushOverlayToBoard().catch(() => {});
        if (!isStillActive() || !this.settings.agent.enabled) return;

        const res = await this.piAgent.runTask({
          task,
          skillPath: validatedSkillPath,
          resetSession,
          timeoutMs: this.settings.agent.toolTimeoutSec * 1000,
          signal: toolAbort.signal,
        });
        if (!isStillActive()) return;

        if (res.status === "needs_confirmation" && res.pendingConfirmation) {
          this.expression = "curious";
          this.lastEffect = "ripple";
          this.effectSeq += 1;
          this.assistantSubtitle = `待本地确认: ${res.pendingConfirmation.summary.slice(0, 28)}`;
        } else if (res.ok) {
          this.expression = "celebrate";
          this.lastEffect = "sparkle";
          this.effectSeq += 1;
          this.assistantSubtitle = res.replyText.slice(0, 48);
        } else {
          this.expression = "confused";
          this.assistantSubtitle = (res.error ?? res.replyText ?? "Pi 执行失败").slice(0, 48);
        }
        await this.pushOverlayToBoard().catch(() => {});

        outputObj = {
          ok: res.ok,
          status: res.status,
          reply: res.replyText,
          tools_used: res.toolsUsed,
          duration_ms: res.durationMs,
          pending_action_id: res.pendingConfirmation?.pendingActionId,
          risk_summary: res.pendingConfirmation?.summary,
          review_detail: res.pendingConfirmation?.reviewDetail,
          confirmation_required_in:
            res.status === "needs_confirmation" ? "local_web_console" : undefined,
          error: res.error,
        };
      } else if (ev.name === "confirm_pi_action" && this.settings.agent.enabled && this.piAgent) {
        const pendingId =
          typeof parsed["pending_action_id"] === "string" ? parsed["pending_action_id"].trim() : "";
        const approve = parsed["approve"] === true;

        if (approve) {
          // P1-1: NEVER allow the model to self-approve a high-risk action!
          this.expression = "curious";
          this.assistantSubtitle = "请在本地配置台点击确认高危操作";
          await this.pushOverlayToBoard().catch(() => {});
          outputObj = {
            ok: false,
            status: "requires_human_confirmation",
            pending_action_id: pendingId,
            error:
              "安全策略禁止模型自行批准高危操作，请提示用户在已认证的本地配置台（或板端独立交互）点击确认。",
          };
        } else {
          this.expression = "neutral";
          this.assistantSubtitle = "已取消该高危操作";
          await this.pushOverlayToBoard().catch(() => {});
          if (!isStillActive() || !this.settings.agent.enabled) return;

          if (this.pendingOptInSkills.has(pendingId)) {
            const cancelled = this.pendingOptInSkills.get(pendingId)!;
            this.pendingOptInSkills.delete(pendingId);
            this.emit("changed");
            outputObj = {
              ok: true,
              status: "aborted",
              reply: `已取消敏感技能：${cancelled.skillName}`,
            };
          } else {
            const res = await this.piAgent.confirmPendingAction(pendingId, false, {
              timeoutMs: this.settings.agent.toolTimeoutSec * 1000,
              expectedSessionId: this.sessionId,
              expectedWorkspaceDir: this.getWorkspaceDir(),
              signal: toolAbort.signal,
            });
            if (!isStillActive()) return;
            this.assistantSubtitle = (res.replyText || res.error || "").slice(0, 48);
            await this.pushOverlayToBoard().catch(() => {});
            outputObj = {
              ok: res.ok,
              status: res.status,
              reply: res.replyText,
              error: res.error,
            };
          }
        }
      } else {
        // Any unknown or disabled tool name is rejected safely
        outputObj = { ok: false, error: `unsupported_tool: ${ev.name}` };
      }

      if (isStillActive()) {
        sendToolResultOnce(outputObj);
      }
    };

    try {
      await Promise.race([executeTool(), timeoutPromise]);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeErr = rawMsg.replace(/[\r\n]+/g, " ").slice(0, 140) || "工具执行异常";
      if (isStillActive()) {
        this.expression = "confused";
        this.assistantSubtitle = `工具异常: ${safeErr.slice(0, 36)}`;
        await this.pushOverlayToBoard().catch(() => {});
        sendToolResultOnce({
          ok: false,
          status: "error",
          error: `工具 ${ev.name} 执行失败: ${safeErr}`,
        });
      }
    } finally {
      if (toolDeadline) clearTimeout(toolDeadline);
      callSignal?.removeEventListener("abort", forwardAbort);
      // Only mutate live state if this tool call still belongs to the active session epoch!
      if (this.sessionEpoch === callEpoch) {
        this.activeTools = Math.max(0, this.activeTools - 1);
        if (!isInstantExpressionTool && this.state === "tool") {
          if (this.boardPlaying) this.state = "speaking";
          else if (this.replyInFlight) this.state = "thinking";
          else {
            this.state = "listening";
            this.idleSinceMs = Date.now();
          }
          void this.pushOverlayToBoard();
        }
        this.emit("changed");
      }
    }
  }

  /**
   * Called by CompanionApp when an `AUDIO_UP` frame arrives from the ESP32-S3.
   * - While `idle`: feeds ONLY local PC KWS (zero cloud connections!), blocked completely if muted.
   * - While `waking`: buffers bounded audio in RAM until provider ready.
   * - While active: sends strictly to the single active provider.
   */
  handleBoardAudioUp(frame: DecodedFrame): void {
    if (frame.channel !== Channel.AUDIO_UP) return;
    if (this.settings.muted || this.state === "error") return;
    const unpacked = unpackAudioPacket(frame.payload);
    if (!unpacked || unpacked.audioPayload.length === 0) return;

    const activeCodec = this.state === "idle" ? this.standbyCodec : this.codec;

    let pcm16k: Buffer;
    if (frame.flags === AudioFlags.OPUS) {
      if (!activeCodec) return;
      try {
        pcm16k = activeCodec.decodeFrame20ms(unpacked.audioPayload);
      } catch {
        return;
      }
    } else if (frame.flags === AudioFlags.PCM_S16LE) {
      pcm16k = Buffer.from(
        unpacked.audioPayload.buffer,
        unpacked.audioPayload.byteOffset,
        unpacked.audioPayload.byteLength,
      );
    } else {
      return;
    }

    // Standby KWS path while idle (zero cloud connection!)
    if (this.state === "idle") {
      if (this.settings.kws.enabled && this.kws.isLoaded()) {
        // Both sync and worker-thread KWS modes emit "detected" -> triggers wake("kws")
        this.kws.feedPcm16k(pcm16k);
      }
      return;
    }

    if (this.state === "waking") {
      if (this.wakeBufferPcm16k.length >= MAX_WAKE_BUFFER_FRAMES) {
        this.wakeBufferPcm16k = [];
        this.lastError = "唤醒缓冲溢出，请重试";
        void this.hangup("wake_buffer_overflow", true);
        return;
      }
      this.wakeBufferPcm16k.push(pcm16k);
      return;
    }

    if (this.provider) {
      this.provider.sendAudioPcm16k(pcm16k);
    }
  }

  handleBoardControl(msg: Record<string, unknown>): void {
    const type = typeof msg["type"] === "string" ? msg["type"] : "";
    const streamId = typeof msg["stream_id"] === "number" ? msg["stream_id"] : 0;
    const playedSamples = typeof msg["played_samples"] === "number" ? msg["played_samples"] : 0;

    if (type === "playback_progress") {
      if (this.lastLatency && this.lastLatency.firstSpeakerProgressMs === null && playedSamples > 0) {
        this.lastLatency.firstSpeakerProgressMs = Date.now() - this.lastLatency.wakeAtMs;
      }
      const plan = this.playback.onBoardProgress(streamId, playedSamples);
      if (this.provider) this.dispatchProgressPlan(this.provider, plan);
      return;
    }

    if (type === "playback_done") {
      if (this.lastLatency && this.lastLatency.firstSpeakerProgressMs === null) {
        this.lastLatency.firstSpeakerProgressMs = Date.now() - this.lastLatency.wakeAtMs;
      }
      const plan = this.playback.onBoardDone(streamId, playedSamples);
      if (this.provider) this.dispatchProgressPlan(this.provider, plan);
      this.onStreamFinishedLocally(streamId);
      return;
    }

    if (type === "playback_stopped") {
      const resolver = this.pendingStopResolvers.get(streamId);
      if (resolver) {
        this.pendingStopResolvers.delete(streamId);
        resolver(playedSamples);
        return;
      }
      const reason = typeof msg["reason"] === "string" ? msg["reason"] : "board_stopped";
      const plan = this.playback.onBoardStopped(streamId, playedSamples, reason);
      if (this.provider) {
        for (const c of plan.completedChunks) {
          this.provider.sendPlaybackChunkCompleted(c.runId, c.turnId, c.chunkId);
        }
        if (plan.playbackStopped) {
          this.provider.sendPlaybackStopped(
            plan.playbackStopped.runId,
            plan.playbackStopped.turnId,
            plan.playbackStopped.playedAudioMs,
            plan.playbackStopped.reason,
            plan.playbackStopped.totalPlayedAudioMs,
          );
        }
      }
      this.onStreamFinishedLocally(streamId);
    }
  }

  private dispatchProgressPlan(
    provider: RealtimeProvider,
    plan: ReturnType<PlaybackTracker["onBoardProgress"]>,
  ): void {
    for (const c of plan.completedChunks) {
      provider.sendPlaybackChunkCompleted(c.runId, c.turnId, c.chunkId);
    }
    if (plan.sendPlaybackCompleted) {
      provider.sendPlaybackCompleted(plan.sendPlaybackCompleted.runId, plan.sendPlaybackCompleted.turnId);
    }
  }

  private onStreamFinishedLocally(streamId: number): void {
    if (this.activeStreamId === streamId) {
      this.activeStreamId = 0;
    }
    this.boardPlaying = this.playback.getActiveStreams().length > 0;
    if (!this.boardPlaying && !this.replyInFlight && this.activeTools === 0 && this.state !== "idle") {
      this.enterListeningOrCooldown();
    }
    this.emit("changed");
  }

  private enterListeningOrCooldown(): void {
    if (this.state === "idle" || this.state === "error") return;
    this.state = "listening";
    this.modelSelectedExpression = null;
    this.autoExpression = null;
    this.autoExprFromTranscript = false;
    this.lastAutoExprAtMs = 0;
    this.expression = "listening";
    this.idleSinceMs = Date.now();
    void this.pushOverlayToBoard();
  }

  private startWatchdogLoop(): void {
    this.stopWatchdogLoop();
    this.tickTimer = setInterval(() => {
      this.tickWatchdog();
    }, 500);
    this.tickTimer.unref?.();
  }

  private stopWatchdogLoop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private tickWatchdog(): void {
    if (this.state === "idle" || this.hangupPromise) return;
    const now = Date.now();

    if (this.sessionStartedAtMs > 0 && now - this.sessionStartedAtMs >= this.settings.maxSessionSec * 1000) {
      void this.hangup("max_session_duration");
      return;
    }

    if (
      this.replyInFlight &&
      !this.boardPlaying &&
      this.activeTools === 0 &&
      this.replyStartedAtMs > 0 &&
      now - this.replyStartedAtMs >= this.replyTimeoutMs
    ) {
      this.lastError = "模型回复超时";
      void this.hangup("reply_timeout");
      return;
    }

    const trulyIdle =
      !this.userSpeaking &&
      !this.replyInFlight &&
      !this.boardPlaying &&
      this.activeTools === 0 &&
      (this.state === "listening" || this.state === "cooldown");

    if (!trulyIdle) {
      this.idleSinceMs = 0;
      return;
    }

    if (this.idleSinceMs === 0) {
      this.idleSinceMs = now;
      return;
    }

    const idleMs = now - this.idleSinceMs;
    const limitMs = this.settings.idleTimeoutSec * 1000;
    if (idleMs >= limitMs) {
      void this.hangup("idle_timeout");
      return;
    }
    if (idleMs >= Math.max(5000, limitMs - 5000) && this.state !== "cooldown") {
      this.state = "cooldown";
      this.assistantSubtitle = `即将自动结束对话 (${Math.ceil((limitMs - idleMs) / 1000)}s)…`;
      void this.pushOverlayToBoard();
      this.emit("changed");
    }
  }

  /**
   * Ends the voice session cleanly:
   *  1. Immediately stops board audio & restores previous work page FIRST (Section 4.5 #6).
   *  2. Clears subtitles & resets KWS stream; re-enables standby KWS if configured & unmuted.
   *  3. Closes cloud provider gracefully in bounded time and reconciles MOSS usage if MOSS.
   */
  async hangup(reason = "manual_hangup", briefErrorDisplay = false): Promise<void> {
    if (this.hangupPromise) return this.hangupPromise;
    if (this.state === "idle" && !this.localPreviewMode && !this.provider) return;

    // Synchronously invalidate session epoch & abort signal BEFORE any await so pending tool calls
    // awaiting voice_ui ACKs can NEVER launch PC tasks after hangup!
    this.sessionEpoch += 1;
    this.sessionAbort?.abort(reason);
    this.sessionAbort = null;
    this.pendingOptInSkills.clear();
    this.approvedOptInSkills.clear();
    this.piAgent?.setActiveVoiceSession(null);

    const run = (async () => {
      this.stopWatchdogLoop();
      if (this.subtitlePushTimer) {
        clearTimeout(this.subtitlePushTimer);
        this.subtitlePushTimer = null;
      }

      const wasLocalPreview = this.localPreviewMode && this.state === "idle" && !this.provider;
      this.localPreviewMode = false;
      const provider = this.provider;
      const providerId = this.activeProviderId;
      const sid = this.sessionId || provider?.sessionId || null;
      const startedAt = this.sessionStartedAtMs;
      const localDurationMs = startedAt > 0 ? Math.max(0, Date.now() - startedAt) : 0;
      const restorePage = this.previousWorkPage;
      const activeStream = this.activeStreamId;

      this.provider = null;
      this.activeProviderId = null;
      this.sessionId = null;
      this.sessionStartedAtMs = 0;
      this.activeStreamId = 0;
      this.wakeBufferPcm16k = [];
      this.downlinkPcmRemainder = Buffer.alloc(0);
      this.userSpeaking = false;
      this.replyInFlight = false;
      this.boardPlaying = false;
      this.activeTools = 0;
      this.idleSinceMs = 0;

      for (const [id, resolver] of this.pendingStopResolvers) {
        resolver(this.playback.getByStreamId(id)?.lastPlayedSamples16k ?? 0);
      }
      this.pendingStopResolvers.clear();

      try {
        // Abort any in-flight Pi agent work immediately on hangup/mute
        if (this.piAgent) {
          void this.piAgent.abortCurrentRun().catch(() => {});
        }
        // Step 1: Stop board voice audio FIRST, release voice-active state, then restore work mode + first frame!
        if (this.board.isConnected() && !wasLocalPreview) {
          this.board.dropPendingAudioDown();
          if (activeStream > 0) {
            await this.board.sendAudioStop(activeStream, reason).catch(() => {});
          }
          await this.board.stopBoardVoiceAudio().catch(() => {});
          if (briefErrorDisplay) {
            await new Promise((r) => setTimeout(r, 300));
          }
        }

        this.state = "idle";
        this.modelSelectedExpression = null;
        this.autoExpression = null;
        this.autoExprFromTranscript = false;
        this.lastAutoExprAtMs = 0;
        this.lastAssistantRunId = "";
        this.expression = "neutral";
        this.lastEffect = null;
        this.userSubtitle = "";
        this.assistantSubtitle = "";
        this.codec?.dispose();
        this.codec = null;
        this.kws.resetStream();

        // Now that voice is idle, exitVoiceModeAndRestore confirms setMode("work") and pushes the first work frame!
        if (this.board.isConnected()) {
          await this.board.exitVoiceModeAndRestore(restorePage).catch(() => {});
        }
        await this.syncKwsStandby().catch(() => {});
        this.emit("changed");

        // Step 2: Bounded cloud close & accounting (non-blocking for board recovery!)
        if (provider) {
          let receiptUsage = null;
          try {
            const closed = await provider.closeGracefully(this.closeReceiptWaitMs);
            receiptUsage = closed?.usage ?? null;
          } catch {
            provider.abort();
          }
          if (sid && providerId === "moss") {
            this.usageTracker.recordSessionEnded(sid, localDurationMs, receiptUsage);
          }
        }
      } finally {
        this.hangupPromise = null;
        this.emit("session_ended", { reason, provider: providerId, sessionId: sid, localDurationMs });
        this.emit("changed");
      }
    })();

    this.hangupPromise = run;
    return run;
  }

  async handleLinkConnected(): Promise<void> {
    if (this.state === "idle") {
      await this.syncKwsStandby();
    }
  }

  async handleLinkDisconnected(): Promise<void> {
    this.kws.resetStream();
    this.standbyCodec?.dispose();
    this.standbyCodec = null;
    if (this.state !== "idle" || this.localPreviewMode || this.provider) {
      await this.hangup("usb_disconnected");
    }
  }

  private scheduleSubtitleOverlayPush(immediate = false): void {
    if (!this.board.isConnected() || this.state === "idle") return;
    const elapsed = Date.now() - this.lastOverlayPushMs;
    if (immediate || elapsed >= 160) {
      if (this.subtitlePushTimer) {
        clearTimeout(this.subtitlePushTimer);
        this.subtitlePushTimer = null;
      }
      void this.pushOverlayToBoard();
      return;
    }
    if (this.subtitlePushTimer) return;
    this.subtitlePushTimer = setTimeout(() => {
      this.subtitlePushTimer = null;
      void this.pushOverlayToBoard();
    }, Math.max(20, 160 - elapsed));
    this.subtitlePushTimer.unref?.();
  }

  private async pushOverlayToBoard(): Promise<void> {
    if (!this.board.isConnected() || (!this.localPreviewMode && this.state === "idle")) return;
    if (this.subtitlePushTimer) {
      clearTimeout(this.subtitlePushTimer);
      this.subtitlePushTimer = null;
    }
    this.lastOverlayPushMs = Date.now();
    const isLocalPreview = this.localPreviewMode && this.state === "idle";
    await this.board
      .sendVoiceUi({
        state: isLocalPreview ? "listening" : this.settings.muted ? "muted" : this.state,
        expression: isLocalPreview ? this.expression : this.settings.muted ? "muted" : this.expression,
        effect: this.lastEffect ?? undefined,
        effectSeq: this.effectSeq,
        skin: this.settings.skin,
        title: isLocalPreview ? "表情预览" : phaseTitle(this.state, this.settings.muted),
        line1: isLocalPreview
          ? `本地预览: ${this.expression}${this.lastEffect ? " + " + this.lastEffect : ""}`
          : this.userSubtitle
            ? `你: ${this.userSubtitle}`
            : "",
        line2: isLocalPreview
          ? "零云端费用 · 按左/右键或点挂断退出"
          : this.assistantSubtitle
            ? `MOSS: ${this.assistantSubtitle}`
            : "",
        muted: isLocalPreview ? false : this.settings.muted,
        micLevel: 0,
      })
      .catch(() => {});
  }

  async shutdown(): Promise<void> {
    await this.hangup("companion_shutdown");
    this.standbyCodec?.dispose();
    this.standbyCodec = null;
    this.kws.dispose();
    this.usageTracker.stop();
  }
}
