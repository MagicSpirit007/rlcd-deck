import type { PiAgentStatusSnapshot } from "./pi-agent-bridge.js";
import type { VoiceAgentGuardMode } from "./pi-guard-extension.js";

export type VoiceProviderId = "moss";

export type EmotionSkinId = "bot_emotion" | "kawaii";

export type VoiceState =
  | "idle"
  | "waking"
  | "listening"
  | "capturing"
  | "thinking"
  | "tool"
  | "speaking"
  | "cooldown"
  | "error";

/**
 * Full 39 BotEmotionLVGL states (matching firmware `expression::LegacyState`).
 */
export const BOT_EMOTION_39_STATES = [
  "sleeping",
  "waking",
  "idle",
  "listening",
  "thinking",
  "searching",
  "working",
  "excited",
  "surprised",
  "suspicious",
  "angry",
  "drowsy",
  "happy",
  "curious",
  "confused",
  "bored",
  "proud",
  "shy",
  "sad",
  "laughing",
  "scared",
  "playful",
  "celebrate",
  "orbit",
  "radar",
  "progress",
  "spawning",
  "humming",
  "loading",
  "dictating",
  "writing",
  "sending",
  "receiving",
  "uploading",
  "notifying",
  "alerting",
  "dragging",
  "bouncing",
  "powering-down",
] as const;

export type BotEmotionStateName = (typeof BOT_EMOTION_39_STATES)[number];

/**
 * Full 10 BotEmotionLVGL one-shot effects (matching firmware `expression::Effect`).
 */
export const BOT_EMOTION_10_EFFECTS = [
  "fireworks",
  "spin-trail",
  "ripple",
  "shake",
  "sparkle",
  "hearts",
  "shockwave",
  "hop",
  "spin-down",
  "spin-cut",
] as const;

export type BotEmotionEffectName = (typeof BOT_EMOTION_10_EFFECTS)[number];

/**
 * All valid `show_expression({ name })` values: 39 canonical BotEmotionLVGL states + M3a aliases.
 */
export const REGISTERED_EXPRESSIONS = [
  "neutral",
  "speaking",
  "sleepy",
  "wink",
  "error",
  ...BOT_EMOTION_39_STATES,
] as const;

export type RegisteredExpression = (typeof REGISTERED_EXPRESSIONS)[number];

export const REGISTERED_EXPRESSION_SET: ReadonlySet<string> = new Set(REGISTERED_EXPRESSIONS);
export const REGISTERED_EFFECT_SET: ReadonlySet<string> = new Set(BOT_EMOTION_10_EFFECTS);

const EFFECT_ALIASES: Record<string, BotEmotionEffectName> = {
  fireworks: "fireworks",
  burst: "fireworks",
  confetti: "fireworks",
  "spin-trail": "spin-trail",
  spin_trail: "spin-trail",
  spinwild: "spin-trail",
  "spin-wild": "spin-trail",
  boot: "spin-trail",
  "power-on": "spin-trail",
  poweron: "spin-trail",
  ripple: "ripple",
  ping: "ripple",
  sonar: "ripple",
  shake: "shake",
  wiggle: "shake",
  "error-shake": "shake",
  sparkle: "sparkle",
  twinkle: "sparkle",
  glitter: "sparkle",
  hearts: "hearts",
  heart: "hearts",
  love: "hearts",
  shockwave: "shockwave",
  shock: "shockwave",
  impact: "shockwave",
  punch: "shockwave",
  hop: "hop",
  jump: "hop",
  "spin-down": "spin-down",
  spin_down: "spin-down",
  shutdown: "spin-down",
  "power-off": "spin-down",
  poweroff: "spin-down",
  "spin-cut": "spin-cut",
  spin_cut: "spin-cut",
  "spin-burst": "spin-cut",
  whirl: "spin-cut",
};

export function normalizeEffectName(raw: string): BotEmotionEffectName | null {
  const key = raw.trim().toLowerCase();
  return EFFECT_ALIASES[key] ?? null;
}

export interface KwsKeywordEntry {
  phrase: string;
  label?: string;
  boost?: number;
  threshold?: number;
  customTokens?: string;
}

export interface KwsSettings {
  enabled: boolean;
  modelDir: string;
  keywords: KwsKeywordEntry[];
  defaultBoost: number;
  defaultThreshold: number;
  cooldownMs: number;
}

export interface KwsStatusSnapshot {
  enabled: boolean;
  modelLoaded: boolean;
  modelDir: string;
  modelName: string;
  activeKeywords: Array<{
    phrase: string;
    label: string;
    tokens: string;
    boost: number;
    threshold: number;
  }>;
  detections: number;
  lastDetectedKeyword: string | null;
  lastDetectedAt: number | null;
  audioProcessedSec: number;
  cpuPercent: number;
  lastError?: string;
}

export interface VoiceAgentSettings {
  /** Enable delegating tasks/files/skills from MOSS voice to local `pi --mode rpc`. */
  enabled: boolean;
  /** Code-enforced guard extension policy: tiered (default), strict, or yolo. */
  guardMode: VoiceAgentGuardMode;
  /** Timeout per Pi agent task in seconds (15..180, default 90). */
  toolTimeoutSec: number;
  /** Persist Pi voice session transcripts on disk (default false -> `--no-session` in RAM). */
  persistSession?: boolean;
}

export function createDefaultVoiceAgentSettings(): VoiceAgentSettings {
  return {
    enabled: true,
    guardMode: "tiered",
    toolTimeoutSec: 90,
    persistSession: false,
  };
}

export interface VoiceSettings {
  provider: VoiceProviderId;
  model: string;
  voiceName: string;
  skin: EmotionSkinId;
  replyLanguage: "zh" | "en" | "auto";
  idleTimeoutSec: number; // 20..30 default 25 (clamped 5..60 for config/tests)
  muted: boolean;
  personaName: string;
  instructions: string;
  preferredDownlinkRate: 16000 | 48000;
  maxSessionSec: number; // safety ceiling (default 600s; lowerable for budget-capped live tests)
  volumeDb: number;
  micGainDb: number;
  refGainDb: number;
  aecNlpLevel: 0 | 1 | 2;
  kws: KwsSettings;
  agent: VoiceAgentSettings;
}

export function createDefaultKwsSettings(): KwsSettings {
  return {
    enabled: false,
    modelDir: "",
    keywords: [
      { phrase: "小墨小墨", label: "小墨小墨", boost: 1.5, threshold: 0.35 },
      { phrase: "你好小墨", label: "你好小墨", boost: 1.5, threshold: 0.35 },
      { phrase: "HEY MOSS", label: "HEY MOSS", boost: 1.5, threshold: 0.35 },
    ],
    defaultBoost: 1.5,
    defaultThreshold: 0.35,
    cooldownMs: 2500,
  };
}

export const LEGACY_DEFAULT_VOICE_INSTRUCTIONS =
  "你是运行在桌面全反射单色副屏上的语音助手。请用简洁、口语化的中文回复，每次尽量控制在 1 到 3 句以内。可根据情绪调用 show_expression 工具切换屏幕表情或播放特效。";

export const LEGACY_DEFAULT_VOICE_INSTRUCTIONS_V2 =
  "你是运行在桌面全反射单色副屏上的语音助手。请用简洁、口语化的中文回复，每次尽量控制在 1 到 3 句以内。你的屏幕会实时展示面部表情：当情绪有明显变化（开心、大笑、好奇、惊讶、害羞、难过、骄傲、调皮等）或用户让你做表情、演示表情时，请主动调用 show_expression 工具（name 选用人脸表情，可搭配 effect 特效），不要只口头答应而不调用工具。";

export const DEFAULT_VOICE_INSTRUCTIONS =
  "你是运行在桌面全反射单色副屏上的智能语音助手，已接入本机 Pi Coding Agent 能力与全机 Skill 检索器。请用简洁、口语化的中文回复，普通闲聊尽量控制在 1 到 3 句以内。1) 情绪有明显变化或用户让你做表情时，主动调用 show_expression 切换屏幕表情或特效；2) 用户让你打开电脑上的文件、文件夹、网址或常用软件时，直接调用 open_on_pc；3) 用户描述需求想找合适的 Skill/技能时，先调用 find_matching_skills 检索并口头推荐最匹配的 1 到 3 个技能名称与用途，用户确认要用时再把 skill_path 交给 run_pi_agent 执行（标记为 optIn 的敏感技能必须由用户在本地配置台点击确认后才能执行）；4) 用户让你查文件、写脚本、整理资料或完成具体电脑任务时，调用 run_pi_agent 委托本机 Pi 处理，然后口语化汇报结果；5) 如果 run_pi_agent 返回 needs_confirmation 或 needs_opt_in_confirmation，必须清晰向用户说明风险内容并请用户在本地配置台点击确认，切勿自行批准；仅在用户明确表示取消时可调用 confirm_pi_action(approve=false) 取消。";

export function createDefaultVoiceSettings(): VoiceSettings {
  return {
    provider: "moss",
    model: "moss-live-1.1",
    voiceName: "",
    skin: "bot_emotion",
    replyLanguage: "zh",
    idleTimeoutSec: 25,
    muted: false,
    personaName: "小墨",
    instructions: DEFAULT_VOICE_INSTRUCTIONS,
    preferredDownlinkRate: 16000,
    maxSessionSec: 600,
    volumeDb: -6,
    micGainDb: 24,
    refGainDb: 6,
    aecNlpLevel: 1,
    kws: createDefaultKwsSettings(),
    agent: createDefaultVoiceAgentSettings(),
  };
}

export interface VoiceOverlayPayload {
  state: VoiceState | "muted";
  expression: RegisteredExpression | "muted";
  effect?: BotEmotionEffectName;
  effectSeq?: number;
  skin?: EmotionSkinId;
  title: string;
  line1: string;
  line2: string;
  muted: boolean;
  micLevel: number;
}

export interface VoiceLatencyMetrics {
  wakeOrigin: "boot_long" | "web_manual" | "kws" | "test";
  wakeAtMs: number;
  overlayReadyMs: number | null;
  providerReadyMs: number | null;
  firstAudioDownMs: number | null;
  firstSpeakerProgressMs: number | null;
}

export interface MossUsageDetail {
  total_duration_ms: number;
  audio_duration_ms: number;
  video_duration_ms: number;
  standby_audio_duration_ms: number;
  standby_audio_and_video_duration_ms: number;
  web_search_count: number;
}

export type MossUsageStatus = "in_progress" | "pending" | "confirmed" | "unconfirmed";

export interface MossSessionUsageRecord {
  sessionId: string;
  startedAt: number;
  endedAt: number | null;
  localDurationMs: number;
  usageStatus: MossUsageStatus;
  usage: MossUsageDetail | null;
  estimatedCostCny: number | null;
  receiptReceived: boolean;
  reconcileAttempts: number;
  lastQueryAt: number | null;
  lastError?: string;
}

export interface PendingOptInSkillConfirmation {
  id: string;
  skillName: string;
  skillPath: string;
  task: string;
  workspaceDir: string;
  sessionId: string;
  createdAt: number;
  expiresAt: number;
}

export interface VoiceSessionStatusSnapshot {
  state: VoiceState;
  provider: VoiceProviderId;
  skin: EmotionSkinId;
  muted: boolean;
  sessionId: string | null;
  expression: RegisteredExpression | "muted";
  lastEffect: BotEmotionEffectName | null;
  userSubtitle: string;
  assistantSubtitle: string;
  activeStreamId: number;
  activeTools: number;
  billingAlert402: boolean;
  billingAlertMessage?: string;
  mossConfigured: boolean;
  localPreviewActive: boolean;
  lastError?: string;
  lastLatency: VoiceLatencyMetrics | null;
  kws: KwsStatusSnapshot;
  agent: PiAgentStatusSnapshot | null;
  pendingOptInConfirmations: PendingOptInSkillConfirmation[];
  settings: VoiceSettings;
}
