import { EventEmitter } from "node:events";
import type { MossUsageDetail, VoiceProviderId } from "./types.js";

export interface RealtimeToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  executionMode?: "sync" | "async_query" | "async_effect";
  readOnly?: boolean;
}

export interface RealtimeConnectOptions {
  apiKey: string;
  model: string;
  voiceName?: string;
  replyLanguage?: "zh" | "en" | "auto";
  personaName?: string;
  instructions?: string;
  preferredDownlinkRate?: 16000 | 48000;
  tools: RealtimeToolDefinition[];
  endpointUrl?: string;
  connectTimeoutMs?: number;
}

export interface ProviderReadyEvent {
  sessionId: string;
  outputSampleRate: number;
  inputSampleRate: number;
  playbackMode: "client" | "server";
}

export interface ProviderAudioStartedEvent {
  runId: string;
  turnId: string;
  kind: string;
}

export interface ProviderAudioChunkEvent {
  runId: string;
  turnId: string;
  chunkId: string;
  durationMs?: number;
  sampleRate: number;
  pcm16: Buffer;
}

export interface ProviderAudioDoneEvent {
  runId: string;
  turnId: string;
}

export interface ProviderAudioStopEvent {
  runId: string;
  turnId: string;
  reason: string;
}

export interface ProviderResponseEndedEvent {
  runId: string;
  turnId: string;
  status: string;
  interrupted?: boolean;
  heardText?: string;
  reason?: string;
}

export interface ProviderToolCallEvent {
  callId: string;
  name: string;
  argumentsJson: string;
}

export interface ProviderTranscriptEvent {
  text: string;
  isFinal: boolean;
  turn?: string;
  runId?: string;
  turnId?: string;
}

export interface ProviderSessionClosedEvent {
  sessionId: string;
  usage: MossUsageDetail | null;
}

export interface ProviderBillingErrorEvent {
  statusCode: number;
  code: string;
  message: string;
}

export interface RealtimeProvider extends EventEmitter {
  readonly providerId: VoiceProviderId;
  readonly sessionId: string | null;
  readonly outputSampleRate: number;

  connect(options: RealtimeConnectOptions): Promise<ProviderReadyEvent>;
  sendAudioPcm16k(pcm16k: Buffer | Uint8Array): void;
  sendPlaybackChunkCompleted(runId: string, turnId: string, chunkId: string): void;
  sendPlaybackCompleted(runId: string, turnId: string): void;
  sendPlaybackStopped(
    runId: string,
    turnId: string,
    playedAudioMs: number,
    reason: string,
    totalPlayedAudioMs?: number,
  ): void;
  sendToolResult(callId: string, output: string): void;
  closeGracefully(waitReceiptMs?: number): Promise<ProviderSessionClosedEvent | null>;
  abort(): void;
}
