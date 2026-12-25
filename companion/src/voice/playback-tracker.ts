import { BOARD_AUDIO_SAMPLE_RATE } from "./audio-codec.js";

export interface TrackedChunk {
  chunkId: string;
  startSample16k: number;
  endSample16k: number;
  durationMs: number;
  acked: boolean;
}

export interface TrackedReplyStream {
  streamId: number;
  runId: string;
  turnId: string;
  chunks: TrackedChunk[];
  totalSamples16k: number;
  audioDoneReceived: boolean;
  completedSent: boolean;
  stopped: boolean;
  lastPlayedSamples16k: number;
}

export interface ChunkAckTarget {
  runId: string;
  turnId: string;
  chunkId: string;
}

export interface ProgressReceiptPlan {
  completedChunks: ChunkAckTarget[];
  sendPlaybackCompleted: { runId: string; turnId: string } | null;
}

export interface StoppedReceiptPlan {
  completedChunks: ChunkAckTarget[];
  playbackStopped: {
    runId: string;
    turnId: string;
    playedAudioMs: number;      // Partial ms of current unconfirmed head chunk (MOSS-Live-1.1)
    totalPlayedAudioMs: number; // Cumulative ms from start of stream
    reason: string;
  } | null;
}

/**
 * Maps cloud reply audio chunks (run_id, turn_id, chunk_id) onto the board's
 * 16 kHz playback sample timeline (`stream_id`, `played_samples`).
 *
 * Strictly enforces DEVELOPMENT_PLAN.md §4.5 #4-#5 & MOSS-Live-1.1 protocol:
 *  - Only emits `playback.chunk.completed` when `played_samples >= chunk.endSample16k`
 *    and `chunk.chunkId` is non-empty (prevents MOSS `invalid_public_request` on empty IDs).
 *  - Only emits `playback.completed` after BOTH `response.audio.done` AND board `playback_done`.
 *  - On barge-in (`response.audio.stop` -> board `playback_stopped`), first confirms any
 *    fully-played chunks, then reports ONLY the partial milliseconds of the current incomplete
 *    head chunk (`played_audio_ms`, 0 if unstarted, never including confirmed chunks or unplayed tail).
 */
export class PlaybackTracker {
  private nextStreamId = 1;
  private readonly streamsById = new Map<number, TrackedReplyStream>();
  private readonly streamIdByRunKey = new Map<string, number>();

  private runKey(runId: string, turnId: string): string {
    return `${runId}\u0000${turnId}`;
  }

  reset(): void {
    this.streamsById.clear();
    this.streamIdByRunKey.clear();
  }

  startReply(runId: string, turnId: string): TrackedReplyStream {
    const key = this.runKey(runId, turnId);
    const existingId = this.streamIdByRunKey.get(key);
    if (existingId !== undefined) {
      const existing = this.streamsById.get(existingId);
      if (existing && !existing.stopped && !existing.completedSent) {
        return existing;
      }
    }

    const streamId = this.nextStreamId++;
    const stream: TrackedReplyStream = {
      streamId,
      runId,
      turnId,
      chunks: [],
      totalSamples16k: 0,
      audioDoneReceived: false,
      completedSent: false,
      stopped: false,
      lastPlayedSamples16k: 0,
    };
    this.streamsById.set(streamId, stream);
    this.streamIdByRunKey.set(key, streamId);
    return stream;
  }

  getByStreamId(streamId: number): TrackedReplyStream | undefined {
    return this.streamsById.get(streamId);
  }

  getByRun(runId: string, turnId: string): TrackedReplyStream | undefined {
    const id = this.streamIdByRunKey.get(this.runKey(runId, turnId));
    return id !== undefined ? this.streamsById.get(id) : undefined;
  }

  getActiveStreams(): TrackedReplyStream[] {
    return Array.from(this.streamsById.values()).filter((s) => !s.stopped && !s.completedSent);
  }

  registerChunk(
    streamId: number,
    chunkId: string,
    samples16k: number,
    declaredDurationMs?: number,
  ): TrackedChunk | null {
    const stream = this.streamsById.get(streamId);
    if (!stream || stream.stopped) return null;
    const startSample16k = stream.totalSamples16k;
    const endSample16k = startSample16k + Math.max(0, samples16k);
    stream.totalSamples16k = endSample16k;

    const computedMs =
      declaredDurationMs !== undefined && Number.isFinite(declaredDurationMs) && declaredDurationMs >= 0
        ? declaredDurationMs
        : Math.round((Math.max(0, samples16k) * 1000) / BOARD_AUDIO_SAMPLE_RATE);

    const chunk: TrackedChunk = {
      chunkId: chunkId.trim(),
      startSample16k,
      endSample16k,
      durationMs: computedMs,
      acked: false,
    };
    stream.chunks.push(chunk);
    return chunk;
  }

  markAudioDone(streamId: number): ProgressReceiptPlan {
    const stream = this.streamsById.get(streamId);
    if (!stream || stream.stopped || stream.completedSent) {
      return { completedChunks: [], sendPlaybackCompleted: null };
    }
    stream.audioDoneReceived = true;
    // If board already reported playback_done before audio_done arrived (e.g. 0-sample reply)
    if (stream.totalSamples16k === 0) {
      stream.completedSent = true;
      return {
        completedChunks: this.collectCompletedChunks(stream, 0),
        sendPlaybackCompleted: { runId: stream.runId, turnId: stream.turnId },
      };
    }
    return { completedChunks: [], sendPlaybackCompleted: null };
  }

  private collectCompletedChunks(stream: TrackedReplyStream, playedSamples16k: number): ChunkAckTarget[] {
    const out: ChunkAckTarget[] = [];
    for (const ch of stream.chunks) {
      if (ch.acked) continue;
      if (playedSamples16k >= ch.endSample16k) {
        ch.acked = true;
        // Guard against empty chunk_id / turn_id (MOSS-Live invalid_public_request edge case)
        if (ch.chunkId && stream.runId && stream.turnId) {
          out.push({
            runId: stream.runId,
            turnId: stream.turnId,
            chunkId: ch.chunkId,
          });
        }
      } else {
        break;
      }
    }
    return out;
  }

  onBoardProgress(streamId: number, playedSamples16k: number): ProgressReceiptPlan {
    const stream = this.streamsById.get(streamId);
    if (!stream || stream.stopped || stream.completedSent) {
      return { completedChunks: [], sendPlaybackCompleted: null };
    }
    const clamped = Math.max(stream.lastPlayedSamples16k, Math.min(playedSamples16k, stream.totalSamples16k));
    stream.lastPlayedSamples16k = clamped;
    const completedChunks = this.collectCompletedChunks(stream, clamped);
    return { completedChunks, sendPlaybackCompleted: null };
  }

  onBoardDone(streamId: number, playedSamples16k: number): ProgressReceiptPlan {
    const stream = this.streamsById.get(streamId);
    if (!stream || stream.stopped || stream.completedSent) {
      return { completedChunks: [], sendPlaybackCompleted: null };
    }
    const effective = Math.max(stream.lastPlayedSamples16k, playedSamples16k, stream.totalSamples16k);
    stream.lastPlayedSamples16k = effective;
    const completedChunks = this.collectCompletedChunks(stream, effective);

    let sendPlaybackCompleted: { runId: string; turnId: string } | null = null;
    if (stream.audioDoneReceived && !stream.completedSent) {
      stream.completedSent = true;
      sendPlaybackCompleted = { runId: stream.runId, turnId: stream.turnId };
    }
    return { completedChunks, sendPlaybackCompleted };
  }

  onBoardStopped(streamId: number, playedSamples16k: number, reason: string): StoppedReceiptPlan {
    const stream = this.streamsById.get(streamId);
    if (!stream || stream.stopped || stream.completedSent) {
      return { completedChunks: [], playbackStopped: null };
    }
    stream.stopped = true;
    const effective = Math.max(stream.lastPlayedSamples16k, Math.min(playedSamples16k, stream.totalSamples16k));
    stream.lastPlayedSamples16k = effective;

    // Step 1: Confirm every chunk that finished completely before the stop
    const completedChunks = this.collectCompletedChunks(stream, effective);

    // Step 2: Compute partial ms played of ONLY the first unconfirmed head chunk
    let playedAudioMs = 0;
    const head = stream.chunks.find((c) => !c.acked);
    if (head && effective > head.startSample16k) {
      const partialSamples = Math.min(effective - head.startSample16k, head.endSample16k - head.startSample16k);
      playedAudioMs = Math.max(0, Math.round((partialSamples * 1000) / BOARD_AUDIO_SAMPLE_RATE));
      if (head.durationMs > 0 && playedAudioMs > head.durationMs) {
        playedAudioMs = head.durationMs;
      }
    }

    const totalPlayedAudioMs = Math.max(0, Math.round((effective * 1000) / BOARD_AUDIO_SAMPLE_RATE));

    return {
      completedChunks,
      playbackStopped:
        stream.runId && stream.turnId
          ? {
              runId: stream.runId,
              turnId: stream.turnId,
              playedAudioMs,
              totalPlayedAudioMs,
              reason: reason || "barge_in",
            }
          : null,
    };
  }
}
