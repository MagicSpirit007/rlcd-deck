import OpusScript from "opusscript";
import { AUDIO_PACKET_HEADER_BYTES } from "../transport/protocol.js";

export const BOARD_AUDIO_SAMPLE_RATE = 16000;
export const BOARD_AUDIO_CHANNELS = 1;
export const BOARD_AUDIO_FRAME_SAMPLES = 320; // 20 ms @ 16 kHz mono
export const BOARD_AUDIO_FRAME_BYTES = BOARD_AUDIO_FRAME_SAMPLES * 2; // 640 B S16LE

export interface AudioPacketHeader {
  streamId: number;
  sampleOffset: number;
  audioPayload: Uint8Array;
}

export function packAudioPacket(
  streamId: number,
  sampleOffset: number,
  audioPayload: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(AUDIO_PACKET_HEADER_BYTES + audioPayload.length);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, streamId >>> 0, true);
  view.setUint32(4, sampleOffset >>> 0, true);
  out.set(audioPayload, AUDIO_PACKET_HEADER_BYTES);
  return out;
}

export function unpackAudioPacket(payload: Uint8Array): AudioPacketHeader | null {
  if (payload.length < AUDIO_PACKET_HEADER_BYTES) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const streamId = view.getUint32(0, true);
  const sampleOffset = view.getUint32(4, true);
  return {
    streamId,
    sampleOffset,
    audioPayload: payload.subarray(AUDIO_PACKET_HEADER_BYTES),
  };
}

/**
 * 16 kHz mono 20 ms raw Opus codec backed by opusscript (Emscripten libopus, zero native build).
 * Wire-compatible with ESP-IDF `esp_opus_enc` / `esp_opus_dec` (16 kHz, 1 ch, 20 ms, raw frames).
 */
export class Opus16kCodec {
  private readonly encoder: OpusScript;
  private readonly decoder: OpusScript;
  private disposed = false;

  constructor() {
    this.encoder = new OpusScript(
      BOARD_AUDIO_SAMPLE_RATE,
      BOARD_AUDIO_CHANNELS,
      OpusScript.Application.VOIP,
    );
    this.decoder = new OpusScript(
      BOARD_AUDIO_SAMPLE_RATE,
      BOARD_AUDIO_CHANNELS,
      OpusScript.Application.VOIP,
    );
  }

  encodeFrame20ms(pcm640: Buffer | Uint8Array): Uint8Array {
    if (this.disposed) throw new Error("Opus16kCodec is disposed");
    const buf =
      pcm640.length === BOARD_AUDIO_FRAME_BYTES
        ? Buffer.isBuffer(pcm640)
          ? pcm640
          : Buffer.from(pcm640.buffer, pcm640.byteOffset, pcm640.byteLength)
        : (() => {
            const padded = Buffer.alloc(BOARD_AUDIO_FRAME_BYTES);
            Buffer.from(pcm640.buffer, pcm640.byteOffset, Math.min(pcm640.byteLength, BOARD_AUDIO_FRAME_BYTES)).copy(padded);
            return padded;
          })();
    const encoded = this.encoder.encode(buf, BOARD_AUDIO_FRAME_SAMPLES);
    return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  }

  decodeFrame20ms(opusPacket: Buffer | Uint8Array): Buffer {
    if (this.disposed) throw new Error("Opus16kCodec is disposed");
    const buf = Buffer.isBuffer(opusPacket)
      ? opusPacket
      : Buffer.from(opusPacket.buffer, opusPacket.byteOffset, opusPacket.byteLength);
    return this.decoder.decode(buf);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.encoder.delete();
    } catch {
      // ignore
    }
    try {
      this.decoder.delete();
    } catch {
      // ignore
    }
  }
}

/**
 * Mono PCM S16LE resampler between cloud rates (48 kHz / 24 kHz / 16 kHz) and board 16 kHz.
 * Uses a 7-tap low-pass FIR for 48k -> 16k decimation to avoid aliasing artifacts,
 * and anti-aliased linear interpolation for other ratios.
 */
export function resamplePcm16Mono(
  inputPcm: Buffer | Uint8Array,
  fromRate: number,
  toRate: number,
): Buffer {
  const usableBytes = inputPcm.byteLength & ~1;
  if (usableBytes === 0) return Buffer.alloc(0);
  if (fromRate === toRate) {
    return Buffer.from(inputPcm.buffer, inputPcm.byteOffset, usableBytes);
  }

  const inSamples = usableBytes >> 1;
  const src = new Int16Array(inSamples);
  const view = new DataView(inputPcm.buffer, inputPcm.byteOffset, usableBytes);
  for (let i = 0; i < inSamples; i++) {
    src[i] = view.getInt16(i * 2, true);
  }

  // Exact 3:1 decimation (48 kHz -> 16 kHz) with symmetric 7-tap low-pass FIR
  if (fromRate === 48000 && toRate === 16000) {
    const outSamples = Math.floor(inSamples / 3);
    const out = Buffer.allocUnsafe(outSamples * 2);
    // Normalized weights summing to 1.0: [0.05, 0.12, 0.21, 0.24, 0.21, 0.12, 0.05]
    for (let o = 0; o < outSamples; o++) {
      const c = o * 3 + 1;
      const s = (idx: number) => src[Math.max(0, Math.min(inSamples - 1, idx))]!;
      const val =
        0.05 * s(c - 3) +
        0.12 * s(c - 2) +
        0.21 * s(c - 1) +
        0.24 * s(c) +
        0.21 * s(c + 1) +
        0.12 * s(c + 2) +
        0.05 * s(c + 3);
      const clamped = Math.max(-32768, Math.min(32767, Math.round(val)));
      out.writeInt16LE(clamped, o * 2);
    }
    return out;
  }

  // General ratio linear resampling (e.g. 24 kHz <-> 16 kHz)
  const outSamples = Math.max(1, Math.round((inSamples * toRate) / fromRate));
  const out = Buffer.allocUnsafe(outSamples * 2);
  const step = fromRate / toRate;
  for (let o = 0; o < outSamples; o++) {
    const pos = o * step;
    const i0 = Math.floor(pos);
    const i1 = Math.min(inSamples - 1, i0 + 1);
    const frac = pos - i0;
    const sample = src[Math.min(inSamples - 1, i0)]! * (1 - frac) + src[i1]! * frac;
    const clamped = Math.max(-32768, Math.min(32767, Math.round(sample)));
    out.writeInt16LE(clamped, o * 2);
  }
  return out;
}

/**
 * Generates a clean 16 kHz mono sine tone PCM buffer (useful for tests and diagnostics).
 */
export function generateSinePcm16k(freqHz: number, durationMs: number, amplitude = 10000): Buffer {
  const samples = Math.round((BOARD_AUDIO_SAMPLE_RATE * durationMs) / 1000);
  const buf = Buffer.allocUnsafe(samples * 2);
  for (let i = 0; i < samples; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * freqHz * i) / BOARD_AUDIO_SAMPLE_RATE) * amplitude);
    buf.writeInt16LE(v, i * 2);
  }
  return buf;
}
