import { EventEmitter } from "node:events";
import WebSocket from "ws";
import type { MossUsageDetail } from "./types.js";
import type {
  ProviderAudioChunkEvent,
  ProviderAudioDoneEvent,
  ProviderAudioStartedEvent,
  ProviderAudioStopEvent,
  ProviderBillingErrorEvent,
  ProviderReadyEvent,
  ProviderResponseEndedEvent,
  ProviderSessionClosedEvent,
  ProviderToolCallEvent,
  ProviderTranscriptEvent,
  RealtimeConnectOptions,
  RealtimeProvider,
} from "./realtime-provider.js";

export const MOSS_REALTIME_DEFAULT_URL = "wss://api.mosi.cn/v1/realtime";

export function parseMossUsageObject(raw: unknown): MossUsageDetail | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const num = (k: string): number => {
    const v = Number(r[k]);
    return Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
  };
  return {
    total_duration_ms: num("total_duration_ms"),
    audio_duration_ms: num("audio_duration_ms"),
    video_duration_ms: num("video_duration_ms"),
    standby_audio_duration_ms: num("standby_audio_duration_ms"),
    standby_audio_and_video_duration_ms: num("standby_audio_and_video_duration_ms"),
    web_search_count: num("web_search_count"),
  };
}

interface PendingAudioContext {
  runId: string;
  turnId: string;
  chunkId: string;
  durationMs?: number;
}

/**
 * Official MOSS-Live-1.1 WebSocket Realtime Provider (`wss://api.mosi.cn/v1/realtime?model=moss-live-1.1`).
 *
 * Strictly follows platform.moss.cn/docs/reference/moss-live/:
 *  1. Auth via `Authorization: Bearer <API Key>` HTTP handshake header (never sent to board).
 *  2. `attach_session` -> wait `session_attached` (save `data.session_id`).
 *  3. Optional `change_voice` -> wait `voice_changed`.
 *  4. `session.update` (persona, instructions, reply_language, tools) -> wait `session.updated` (`data.error === ""`).
 *  5. `media.configure` (request 16 kHz or 48 kHz pcm16 downlink, client playback mode) -> wait `media.configured`.
 *  6. `mic_state` (`enabled: true`) -> stream raw 16 kHz mono PCM16 binary frames.
 *  7. Pair `response.audio.context` JSON with subsequent binary PCM frame.
 *  8. Deduplicate `response.function_call_arguments.done` & `response.done` by `call_id`;
 *     send `conversation.item.create` -> wait `conversation.item.created` -> send `response.create(call_ids)`.
 *  9. Graceful close: `mic_state(false)` -> `session.close` -> wait up to 5s for `session.closed`.
 * 10. Detect HTTP 402 or `billing_error` / `insufficient_credits` and emit `billing_error_402`.
 */
export class MossLiveProvider extends EventEmitter implements RealtimeProvider {
  public readonly providerId = "moss" as const;
  public sessionId: string | null = null;
  public outputSampleRate = 48000;

  private ws: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private pendingAudioCtxQueue: PendingAudioContext[] = [];
  private handledToolCallIds = new Set<string>();
  private pendingToolOutputCallIds = new Set<string>();
  private closedReceipt: ProviderSessionClosedEvent | null = null;
  private closeReceiptResolver: ((evt: ProviderSessionClosedEvent | null) => void) | null = null;
  private closing = false;
  private readyResolved = false;

  async connect(options: RealtimeConnectOptions): Promise<ProviderReadyEvent> {
    if (this.ws) {
      this.abort();
    }
    this.sessionId = null;
    this.outputSampleRate = 48000;
    this.pendingAudioCtxQueue = [];
    this.handledToolCallIds.clear();
    this.pendingToolOutputCallIds.clear();
    this.closedReceipt = null;
    this.closeReceiptResolver = null;
    this.closing = false;
    this.readyResolved = false;

    const base = options.endpointUrl ?? MOSS_REALTIME_DEFAULT_URL;
    const url = new URL(base);
    if (!url.searchParams.has("model")) {
      url.searchParams.set("model", options.model || "moss-live-1.1");
    }
    const timeoutMs = Math.max(2000, options.connectTimeoutMs ?? 12000);

    return new Promise<ProviderReadyEvent>((resolve, reject) => {
      let settled = false;
      const finishOk = (ev: ProviderReadyEvent) => {
        if (settled) return;
        settled = true;
        this.readyResolved = true;
        clearTimeout(connectTimer);
        this.emit("ready", ev);
        resolve(ev);
      };
      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        this.abort();
        reject(err);
      };

      const connectTimer = setTimeout(() => {
        finishErr(new Error(`MOSS WebSocket connect/handshake timeout (${timeoutMs} ms)`));
      }, timeoutMs);

      const ws = new WebSocket(url.toString(), {
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
        },
        handshakeTimeout: Math.min(timeoutMs, 10000),
      });
      this.ws = ws;

      let stage: "attach" | "voice" | "update" | "media" | "ready" = "attach";
      let playbackMode: "client" | "server" = "client";

      const sendSessionUpdate = () => {
        stage = "update";
        const sessionObj: Record<string, unknown> = {};
        if (options.personaName) {
          sessionObj["persona"] = {
            name: options.personaName,
            prompt: options.instructions || `你是友好的桌面语音助手${options.personaName}。`,
          };
        }
        if (options.instructions) {
          sessionObj["instructions"] = options.instructions;
        }
        if (options.replyLanguage && options.replyLanguage !== "auto") {
          sessionObj["reply_language"] = options.replyLanguage;
        }
        if (options.tools.length > 0) {
          sessionObj["tools"] = options.tools.map((t) => ({
            type: "function",
            name: t.name,
            description: t.description,
            parameters: t.parameters,
            execution_mode: t.executionMode ?? "sync",
            read_only: t.readOnly ?? false,
          }));
        }
        this.sendJson({ action: "session.update", session: sessionObj });
      };

      const sendMediaConfigure = () => {
        stage = "media";
        const desiredRate = options.preferredDownlinkRate ?? 16000;
        this.sendJson({
          action: "media.configure",
          output_audio: {
            format: "pcm16",
            sample_rate: desiredRate,
          },
          input_audio: {
            format: "pcm16",
          },
          playback: "client",
        });
      };

      const finalizeReady = () => {
        stage = "ready";
        this.sendJson({ action: "mic_state", enabled: true });
        this.startPingLoop();
        finishOk({
          sessionId: this.sessionId ?? "",
          outputSampleRate: this.outputSampleRate,
          inputSampleRate: 16000,
          playbackMode,
        });
      };

      ws.on("unexpected-response", (_req, res) => {
        const status = res.statusCode ?? 0;
        let body = "";
        res.on("data", (chunk: Buffer) => {
          if (body.length < 4096) body += chunk.toString("utf8");
        });
        res.on("end", () => {
          let message = `HTTP ${status}`;
          let code = `http_${status}`;
          try {
            const parsed = JSON.parse(body) as { error?: { code?: string; message?: string } };
            if (parsed.error?.code) code = parsed.error.code;
            if (parsed.error?.message) message = parsed.error.message;
          } catch {
            if (body.trim()) message = `${message}: ${body.trim().slice(0, 160)}`;
          }
          if (status === 402) {
            const ev: ProviderBillingErrorEvent = { statusCode: 402, code, message };
            this.emit("billing_error_402", ev);
          }
          finishErr(new Error(`MOSS handshake failed (${status} ${code}): ${message}`));
        });
      });

      ws.on("open", () => {
        this.sendJson({
          action: "attach_session",
          session_id: null,
          memory_scope: "session",
        });
      });

      ws.on("message", (raw: WebSocket.RawData, isBinary: boolean) => {
        if (isBinary) {
          const buf = Buffer.isBuffer(raw)
            ? raw
            : Array.isArray(raw)
              ? Buffer.concat(raw)
              : Buffer.from(raw);
          this.handleBinaryAudio(buf);
          return;
        }

        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        } catch {
          return;
        }
        const action = typeof msg["action"] === "string" ? msg["action"] : "";
        const data = (msg["data"] && typeof msg["data"] === "object"
          ? msg["data"]
          : {}) as Record<string, unknown>;

        if (stage !== "ready") {
          if (action === "session_attached" && stage === "attach") {
            const sid = typeof data["session_id"] === "string" ? data["session_id"] : "";
            this.sessionId = sid;
            if (options.voiceName) {
              stage = "voice";
              this.sendJson({ action: "change_voice", voice_name: options.voiceName });
            } else {
              sendSessionUpdate();
            }
            return;
          }
          if (action === "voice_changed" && stage === "voice") {
            sendSessionUpdate();
            return;
          }
          if (action === "session.updated" && stage === "update") {
            const errStr = typeof data["error"] === "string" ? data["error"] : "";
            if (errStr) {
              finishErr(new Error(`MOSS session.update rejected: ${errStr}`));
              return;
            }
            sendMediaConfigure();
            return;
          }
          if (action === "media.configured" && stage === "media") {
            const errStr = typeof data["error"] === "string" ? data["error"] : "";
            if (!errStr) {
              const outAudio = data["output_audio"] as Record<string, unknown> | undefined;
              const sr = Number(outAudio?.["sample_rate"]);
              if (sr === 16000 || sr === 24000 || sr === 48000) {
                this.outputSampleRate = sr;
              }
              if (data["playback"] === "server" || data["playback"] === "client") {
                playbackMode = data["playback"];
              }
            }
            finalizeReady();
            return;
          }
          if (action === "error") {
            const errObj = (data["error"] as Record<string, unknown> | undefined) ?? {};
            const code = String(errObj["code"] ?? "error");
            const message = String(errObj["message"] ?? JSON.stringify(msg));
            if (code === "billing_error" || code === "insufficient_credits") {
              this.emit("billing_error_402", { statusCode: 402, code, message } satisfies ProviderBillingErrorEvent);
            }
            if (stage === "media") {
              // If server doesn't support custom media.configure rate, fall back safely to default 48 kHz
              this.outputSampleRate = 48000;
              finalizeReady();
              return;
            }
            finishErr(new Error(`MOSS error (${code}): ${message}`));
            return;
          }
        }

        this.handleServerEvent(action, data);
      });

      ws.on("error", (err) => {
        if (!settled) {
          finishErr(err instanceof Error ? err : new Error(String(err)));
        } else {
          this.emit("error", err instanceof Error ? err : new Error(String(err)));
        }
      });

      ws.on("close", (code, reasonBuf) => {
        this.stopPingLoop();
        const reason = reasonBuf.toString("utf8");
        if (!settled) {
          finishErr(new Error(`MOSS WebSocket closed during handshake (code=${code} ${reason})`));
        } else {
          if (this.closeReceiptResolver) {
            const r = this.closeReceiptResolver;
            this.closeReceiptResolver = null;
            r(this.closedReceipt);
          }
          this.emit("disconnected", { code, reason, graceful: this.closing });
        }
      });
    });
  }

  private startPingLoop(): void {
    this.stopPingLoop();
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.sendJson({ action: "ping", timestamp: Date.now() });
      }
    }, 20_000);
    this.pingTimer.unref?.();
  }

  private stopPingLoop(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private sendJson(obj: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  private handleBinaryAudio(pcmBuf: Buffer): void {
    const ctx = this.pendingAudioCtxQueue.shift();
    if (!ctx) return;
    const ev: ProviderAudioChunkEvent = {
      runId: ctx.runId,
      turnId: ctx.turnId,
      chunkId: ctx.chunkId,
      durationMs: ctx.durationMs,
      sampleRate: this.outputSampleRate,
      pcm16: pcmBuf,
    };
    this.emit("audio_chunk", ev);
  }

  private dispatchToolCallOnce(callId: string, name: string, argumentsJson: string): void {
    if (!callId || !name) return;
    if (this.handledToolCallIds.has(callId)) return;
    this.handledToolCallIds.add(callId);
    const ev: ProviderToolCallEvent = { callId, name, argumentsJson };
    this.emit("tool_call", ev);
  }

  private handleServerEvent(action: string, data: Record<string, unknown>): void {
    switch (action) {
      case "input.speech.started":
        this.emit("speech_started");
        return;
      case "input.speech.stopped":
        this.emit("speech_stopped");
        return;
      case "input.transcript.updated":
      case "input.transcript.done":
      case "input.transcript.revised": {
        const text = typeof data["text"] === "string" ? data["text"] : "";
        const ev: ProviderTranscriptEvent = {
          text,
          isFinal: action !== "input.transcript.updated",
          turn: typeof data["turn"] === "string" ? data["turn"] : undefined,
        };
        this.emit("user_transcript", ev);
        return;
      }
      case "input.completed":
        if (data["outcome"] === "response") {
          this.emit("response_created", {
            runId: String(data["run_id"] ?? ""),
            turnId: "",
            kind: "speech",
          });
        }
        return;
      case "response.created":
        this.emit("response_created", {
          runId: String(data["run_id"] ?? ""),
          turnId: String(data["turn_id"] ?? ""),
          kind: String(data["kind"] ?? "speech"),
        });
        return;
      case "output.transcript.updated":
      case "output.transcript.done": {
        const text = typeof data["text"] === "string" ? data["text"] : "";
        const ev: ProviderTranscriptEvent = {
          text,
          isFinal: action === "output.transcript.done",
          runId: typeof data["run_id"] === "string" ? data["run_id"] : undefined,
          turnId: typeof data["turn_id"] === "string" ? data["turn_id"] : undefined,
        };
        this.emit("assistant_transcript", ev);
        return;
      }
      case "response.audio.started": {
        const ev: ProviderAudioStartedEvent = {
          runId: String(data["run_id"] ?? ""),
          turnId: String(data["turn_id"] ?? ""),
          kind: String(data["kind"] ?? "speech"),
        };
        this.emit("audio_started", ev);
        return;
      }
      case "response.audio.context": {
        this.pendingAudioCtxQueue.push({
          runId: String(data["run_id"] ?? ""),
          turnId: String(data["turn_id"] ?? ""),
          chunkId: String(data["chunk_id"] ?? ""),
          durationMs: typeof data["duration_ms"] === "number" ? data["duration_ms"] : undefined,
        });
        return;
      }
      case "response.audio.done": {
        const ev: ProviderAudioDoneEvent = {
          runId: String(data["run_id"] ?? ""),
          turnId: String(data["turn_id"] ?? ""),
        };
        this.emit("audio_done", ev);
        return;
      }
      case "response.audio.stop": {
        const runId = String(data["run_id"] ?? "");
        const turnId = String(data["turn_id"] ?? "");
        // Drop any queued unpaired binary context belonging to the stopped run
        this.pendingAudioCtxQueue = this.pendingAudioCtxQueue.filter(
          (c) => !(c.runId === runId && c.turnId === turnId),
        );
        const ev: ProviderAudioStopEvent = {
          runId,
          turnId,
          reason: String(data["reason"] ?? "barge_in"),
        };
        this.emit("audio_stop", ev);
        return;
      }
      case "response.ended": {
        const ev: ProviderResponseEndedEvent = {
          runId: String(data["run_id"] ?? ""),
          turnId: String(data["turn_id"] ?? ""),
          status: String(data["status"] ?? "completed"),
          interrupted: false,
        };
        this.emit("response_ended", ev);
        return;
      }
      case "response.interrupted": {
        const ev: ProviderResponseEndedEvent = {
          runId: String(data["run_id"] ?? ""),
          turnId: String(data["turn_id"] ?? ""),
          status: "interrupted",
          interrupted: true,
          heardText: typeof data["text"] === "string" ? data["text"] : undefined,
          reason: typeof data["reason"] === "string" ? data["reason"] : undefined,
        };
        this.emit("response_interrupted", ev);
        return;
      }
      case "response.function_call_arguments.done": {
        const callId = String(data["call_id"] ?? "");
        const name = String(data["name"] ?? "");
        const args = typeof data["arguments"] === "string" ? data["arguments"] : "{}";
        this.dispatchToolCallOnce(callId, name, args);
        return;
      }
      case "response.done": {
        const resp = data["response"] as Record<string, unknown> | undefined;
        const output = Array.isArray(resp?.["output"]) ? resp["output"] : [];
        for (const item of output) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          if (rec["type"] === "function_call") {
            this.dispatchToolCallOnce(
              String(rec["call_id"] ?? ""),
              String(rec["name"] ?? ""),
              typeof rec["arguments"] === "string" ? rec["arguments"] : "{}",
            );
          }
        }
        return;
      }
      case "conversation.item.created": {
        const item = data["item"] as Record<string, unknown> | undefined;
        if (item?.["type"] === "function_call_output") {
          const callId = String(item["call_id"] ?? "");
          if (callId && this.pendingToolOutputCallIds.has(callId)) {
            this.pendingToolOutputCallIds.delete(callId);
            // Official MOSS-Live flow: after conversation.item.created, trigger response.create(call_ids)
            this.sendJson({
              action: "response.create",
              response: { call_ids: [callId] },
            });
          }
        }
        return;
      }
      case "session.closed": {
        const sid = typeof data["session_id"] === "string" ? data["session_id"] : (this.sessionId ?? "");
        const usage = parseMossUsageObject(data["usage"]);
        const ev: ProviderSessionClosedEvent = { sessionId: sid, usage };
        this.closedReceipt = ev;
        this.emit("session_closed", ev);
        if (this.closeReceiptResolver) {
          const r = this.closeReceiptResolver;
          this.closeReceiptResolver = null;
          r(ev);
        }
        return;
      }
      case "error": {
        const errObj = (data["error"] as Record<string, unknown> | undefined) ?? {};
        const code = String(errObj["code"] ?? "error");
        const message = String(errObj["message"] ?? "MOSS error");
        if (code === "billing_error" || code === "insufficient_credits") {
          const bev: ProviderBillingErrorEvent = { statusCode: 402, code, message };
          this.emit("billing_error_402", bev);
        }
        this.emit("error", new Error(`MOSS error (${code}): ${message}`));
        return;
      }
      default:
        return;
    }
  }

  sendAudioPcm16k(pcm16k: Buffer | Uint8Array): void {
    if (!this.readyResolved || this.closing || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    this.ws.send(pcm16k, { binary: true });
  }

  sendPlaybackChunkCompleted(runId: string, turnId: string, chunkId: string): void {
    if (!runId || !turnId || !chunkId) return;
    this.sendJson({
      action: "playback.chunk.completed",
      run_id: runId,
      turn_id: turnId,
      chunk_id: chunkId,
    });
  }

  sendPlaybackCompleted(runId: string, turnId: string): void {
    if (!runId || !turnId) return;
    this.sendJson({
      action: "playback.completed",
      run_id: runId,
      turn_id: turnId,
    });
  }

  sendPlaybackStopped(runId: string, turnId: string, playedAudioMs: number, reason: string): void {
    if (!runId || !turnId) return;
    this.sendJson({
      action: "playback.stopped",
      run_id: runId,
      turn_id: turnId,
      played_audio_ms: Math.max(0, Math.round(playedAudioMs)),
      reason: reason || "barge_in",
    });
  }

  sendToolResult(callId: string, output: string): void {
    if (!callId) return;
    this.pendingToolOutputCallIds.add(callId);
    this.sendJson({
      action: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output,
      },
    });
  }

  async closeGracefully(waitReceiptMs = 5000): Promise<ProviderSessionClosedEvent | null> {
    if (this.closedReceipt) {
      this.abort();
      return this.closedReceipt;
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.abort();
      return null;
    }

    this.closing = true;
    this.stopPingLoop();
    this.sendJson({ action: "mic_state", enabled: false });
    this.sendJson({ action: "session.close" });

    const receipt = await new Promise<ProviderSessionClosedEvent | null>((resolve) => {
      const timer = setTimeout(() => {
        if (this.closeReceiptResolver) {
          this.closeReceiptResolver = null;
          resolve(this.closedReceipt);
        }
      }, Math.max(200, waitReceiptMs));
      timer.unref?.();

      this.closeReceiptResolver = (ev) => {
        clearTimeout(timer);
        resolve(ev);
      };
    });

    this.abort();
    return receipt;
  }

  abort(): void {
    this.closing = true;
    this.stopPingLoop();
    this.pendingAudioCtxQueue = [];
    this.pendingToolOutputCallIds.clear();
    if (this.closeReceiptResolver) {
      const r = this.closeReceiptResolver;
      this.closeReceiptResolver = null;
      r(this.closedReceipt);
    }
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // ignore
      }
    }
  }
}
