/**
 * rlcd-deck Wire Protocol v1
 *
 * Frame layout (little-endian multi-byte integers, 11 B overhead):
 *   AA 55 | Ver:u8 | Channel:u8 | Flags:u8 | Seq:u16 | Len:u16 | Payload:Len | CRC:u16
 *
 * CRC-16/CCITT-FALSE: poly=0x1021, init=0xFFFF, refin=false, refout=false, xorout=0x0000
 * Covered bytes: [Ver .. end of Payload].
 */

export const PROTO_MAGIC_0 = 0xaa;
export const PROTO_MAGIC_1 = 0x55;
export const PROTO_VERSION = 1;
export const PROTO_HEADER_SIZE = 9;
export const PROTO_CRC_SIZE = 2;
export const PROTO_OVERHEAD = PROTO_HEADER_SIZE + PROTO_CRC_SIZE; // 11 bytes

export const ST7305_FRAME_BYTES = 15000;

export const Channel = {
  DISPLAY_FRAME: 0x01,
  AUDIO_UP: 0x02,
  AUDIO_DOWN: 0x03,
  INPUT_EVENT: 0x04,
  CTRL_JSON: 0x05,
  LOG_TEXT: 0x06,
} as const;

export type ChannelId = (typeof Channel)[keyof typeof Channel];

export const DisplayFlags = {
  RAW: 0x00,
  PACKBITS: 0x01,
} as const;

export const AudioFlags = {
  OPUS: 0x00,
  PCM_S16LE: 0x01,
} as const;

export const AUDIO_PACKET_HEADER_BYTES = 8; // stream_id:u32 + sample_offset:u32
export const MAX_AUDIO_PAYLOAD = 2048;
export const MAX_INPUT_PAYLOAD = 512;
export const MAX_CTRL_PAYLOAD = 4096;
export const MAX_LOG_PAYLOAD = 512;
export const MAX_FRAME_SIZE = PROTO_OVERHEAD + ST7305_FRAME_BYTES;

// Precomputed CRC-16/CCITT-FALSE lookup table
const CRC16_TABLE = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let crc = i << 8;
  for (let b = 0; b < 8; b++) {
    crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  CRC16_TABLE[i] = crc;
}

export function crc16CcittFalse(data: Uint8Array, start = 0, end = data.length): number {
  let crc = 0xffff;
  for (let i = start; i < end; i++) {
    crc = (((crc << 8) & 0xffff) ^ CRC16_TABLE[((crc >> 8) ^ data[i]!) & 0xff]!) & 0xffff;
  }
  return crc;
}

// Precomputed CRC-32/ISO-HDLC lookup table (used by skills_sync)
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let b = 0; b < 8; b++) {
    c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32IsoHdlc(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = (CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function validateFrameHeader(
  ver: number,
  channel: number,
  flags: number,
  len: number,
): boolean {
  if (ver !== PROTO_VERSION) return false;
  switch (channel) {
    case Channel.DISPLAY_FRAME:
      if (flags === DisplayFlags.RAW) return len === ST7305_FRAME_BYTES;
      if (flags === DisplayFlags.PACKBITS) return len >= 1 && len < ST7305_FRAME_BYTES;
      return false;
    case Channel.AUDIO_UP:
    case Channel.AUDIO_DOWN:
      if (flags !== AudioFlags.OPUS && flags !== AudioFlags.PCM_S16LE) return false;
      return len >= AUDIO_PACKET_HEADER_BYTES && len <= MAX_AUDIO_PAYLOAD;
    case Channel.INPUT_EVENT:
      return flags === 0 && len >= 2 && len <= MAX_INPUT_PAYLOAD;
    case Channel.CTRL_JSON:
      return flags === 0 && len >= 2 && len <= MAX_CTRL_PAYLOAD;
    case Channel.LOG_TEXT:
      return flags === 0 && len <= MAX_LOG_PAYLOAD;
    default:
      return false;
  }
}

export interface DecodedFrame {
  ver: number;
  channel: ChannelId;
  flags: number;
  seq: number;
  payload: Uint8Array;
}

export function encodeFrame(
  channel: ChannelId,
  flags: number,
  seq: number,
  payload: Uint8Array,
): Uint8Array {
  const len = payload.length;
  if (!validateFrameHeader(PROTO_VERSION, channel, flags, len)) {
    throw new Error(
      `Invalid frame header: channel=0x${channel.toString(16)} flags=0x${flags.toString(16)} len=${len}`,
    );
  }
  const out = new Uint8Array(PROTO_OVERHEAD + len);
  out[0] = PROTO_MAGIC_0;
  out[1] = PROTO_MAGIC_1;
  out[2] = PROTO_VERSION;
  out[3] = channel;
  out[4] = flags;
  out[5] = seq & 0xff;
  out[6] = (seq >>> 8) & 0xff;
  out[7] = len & 0xff;
  out[8] = (len >>> 8) & 0xff;
  out.set(payload, PROTO_HEADER_SIZE);
  const crc = crc16CcittFalse(out, 2, PROTO_HEADER_SIZE + len);
  out[PROTO_HEADER_SIZE + len] = crc & 0xff;
  out[PROTO_HEADER_SIZE + len + 1] = (crc >>> 8) & 0xff;
  return out;
}

export function encodeJsonFrame(
  channel: typeof Channel.CTRL_JSON | typeof Channel.INPUT_EVENT,
  seq: number,
  obj: unknown,
): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify(obj));
  return encodeFrame(channel, 0, seq, payload);
}

/**
 * Standard PackBits encoder over an arbitrary byte stream.
 * Control byte (signed int8):
 *   0..127   -> copy (ctrl + 1) literal bytes
 *  -127..-1  -> repeat next byte (1 - ctrl) times (2..128)
 *  -128      -> NOP
 */
export function packbitsEncode(input: Uint8Array): Uint8Array {
  const n = input.length;
  if (n === 0) return new Uint8Array(0);
  // Worst case expansion: every 128 bytes adds 1 header byte
  const out = new Uint8Array(n + Math.ceil(n / 128) + 2);
  let outPos = 0;
  let i = 0;

  while (i < n) {
    // Check run length at i
    let runLen = 1;
    while (i + runLen < n && runLen < 128 && input[i + runLen] === input[i]) {
      runLen++;
    }
    if (runLen >= 3) {
      out[outPos++] = (257 - runLen) & 0xff; // signed (1 - runLen)
      out[outPos++] = input[i]!;
      i += runLen;
      continue;
    }

    // Collect literal run until we hit a repeat run of >= 3 (or 128 bytes)
    const litStart = i;
    while (i < n && i - litStart < 128) {
      let nextRun = 1;
      while (i + nextRun < n && nextRun < 3 && input[i + nextRun] === input[i]) {
        nextRun++;
      }
      if (nextRun >= 3) break;
      i++;
    }
    const litLen = i - litStart;
    if (litLen === 2 && input[litStart] === input[litStart + 1] && i === n) {
      // Trailing 2-byte run is 2 bytes vs 3 bytes as literal
      out[outPos++] = 0xff; // -1 => repeat 2 times
      out[outPos++] = input[litStart]!;
    } else {
      out[outPos++] = litLen - 1;
      out.set(input.subarray(litStart, litStart + litLen), outPos);
      outPos += litLen;
    }
  }
  return out.subarray(0, outPos);
}

/**
 * Strict PackBits decoder:
 * Returns null if input overflows output, truncates mid-token, fails to exhaust input,
 * or output length does not exactly equal expectedLen.
 */
export function packbitsDecode(input: Uint8Array, expectedLen = ST7305_FRAME_BYTES): Uint8Array | null {
  const out = new Uint8Array(expectedLen);
  let inPos = 0;
  let outPos = 0;

  while (inPos < input.length) {
    const rawCtrl = input[inPos++]!;
    const ctrl = rawCtrl < 128 ? rawCtrl : rawCtrl - 256;
    if (ctrl === -128) {
      continue; // NOP
    }
    if (ctrl >= 0) {
      const count = ctrl + 1;
      if (inPos + count > input.length) return null;
      if (outPos + count > expectedLen) return null;
      out.set(input.subarray(inPos, inPos + count), outPos);
      inPos += count;
      outPos += count;
    } else {
      const count = 1 - ctrl;
      if (inPos >= input.length) return null;
      if (outPos + count > expectedLen) return null;
      const val = input[inPos++]!;
      out.fill(val, outPos, outPos + count);
      outPos += count;
    }
  }

  if (inPos !== input.length || outPos !== expectedLen) return null;
  return out;
}

export function encodeDisplayFrame(
  seq: number,
  rawFrame15000: Uint8Array,
  allowPackbits = true,
): { wire: Uint8Array; compressed: boolean; payloadBytes: number } {
  if (rawFrame15000.length !== ST7305_FRAME_BYTES) {
    throw new Error(`Expected ${ST7305_FRAME_BYTES}-byte frame, got ${rawFrame15000.length}`);
  }
  if (allowPackbits) {
    const packed = packbitsEncode(rawFrame15000);
    if (packed.length < ST7305_FRAME_BYTES) {
      return {
        wire: encodeFrame(Channel.DISPLAY_FRAME, DisplayFlags.PACKBITS, seq, packed),
        compressed: true,
        payloadBytes: packed.length,
      };
    }
  }
  return {
    wire: encodeFrame(Channel.DISPLAY_FRAME, DisplayFlags.RAW, seq, rawFrame15000),
    compressed: false,
    payloadBytes: ST7305_FRAME_BYTES,
  };
}

export interface ParserStats {
  framesOk: number;
  badHeaders: number;
  crcErrors: number;
  timeouts: number;
  droppedGarbageBytes: number;
}

export class FrameParser {
  private buf: Uint8Array;
  private len = 0;
  private candidateStartedAtMs = 0;
  private readonly frameTimeoutMs: number;
  public readonly stats: ParserStats = {
    framesOk: 0,
    badHeaders: 0,
    crcErrors: 0,
    timeouts: 0,
    droppedGarbageBytes: 0,
  };

  constructor(frameTimeoutMs = 500) {
    this.buf = new Uint8Array(MAX_FRAME_SIZE * 2);
    this.frameTimeoutMs = frameTimeoutMs;
  }

  reset(): void {
    this.len = 0;
    this.candidateStartedAtMs = 0;
  }

  private ensureCapacity(extra: number): void {
    if (this.len + extra <= this.buf.length) return;
    let newCap = this.buf.length * 2;
    while (newCap < this.len + extra) newCap *= 2;
    const next = new Uint8Array(newCap);
    next.set(this.buf.subarray(0, this.len), 0);
    this.buf = next;
  }

  private discardPrefix(count: number): void {
    if (count <= 0) return;
    if (count >= this.len) {
      this.len = 0;
    } else {
      this.buf.copyWithin(0, count, this.len);
      this.len -= count;
    }
  }

  /**
   * Call periodically or before feeding new data if partial-frame timeout recovery is needed.
   */
  tickTimeout(nowMs = Date.now()): DecodedFrame[] {
    if (this.len === 0 || this.candidateStartedAtMs === 0) return [];
    if (nowMs - this.candidateStartedAtMs < this.frameTimeoutMs) return [];
    this.stats.timeouts++;
    // Advance past the failed candidate's 0xAA byte and resync
    this.discardPrefix(1);
    this.candidateStartedAtMs = 0;
    return this.drain(nowMs);
  }

  feed(chunk: Uint8Array, nowMs = Date.now()): DecodedFrame[] {
    const out: DecodedFrame[] = [];
    if (this.len > 0 && this.candidateStartedAtMs > 0 && nowMs - this.candidateStartedAtMs >= this.frameTimeoutMs) {
      this.stats.timeouts++;
      this.discardPrefix(1);
      this.candidateStartedAtMs = 0;
      out.push(...this.drain(nowMs));
    }
    if (chunk.length > 0) {
      this.ensureCapacity(chunk.length);
      this.buf.set(chunk, this.len);
      this.len += chunk.length;
      out.push(...this.drain(nowMs));
    }
    return out;
  }

  private drain(nowMs: number): DecodedFrame[] {
    const frames: DecodedFrame[] = [];

    while (this.len > 0) {
      // 1. Find magic AA 55
      let magicIdx = -1;
      for (let i = 0; i < this.len - 1; i++) {
        if (this.buf[i] === PROTO_MAGIC_0 && this.buf[i + 1] === PROTO_MAGIC_1) {
          magicIdx = i;
          break;
        }
      }
      if (magicIdx < 0) {
        // Keep trailing 0xAA in case 0x55 arrives in next chunk
        const keep = this.buf[this.len - 1] === PROTO_MAGIC_0 ? 1 : 0;
        const drop = this.len - keep;
        if (drop > 0) {
          this.stats.droppedGarbageBytes += drop;
          this.discardPrefix(drop);
        }
        this.candidateStartedAtMs = 0;
        break;
      }
      if (magicIdx > 0) {
        this.stats.droppedGarbageBytes += magicIdx;
        this.discardPrefix(magicIdx);
        this.candidateStartedAtMs = 0;
      }

      // Now buf[0] == 0xAA, buf[1] == 0x55
      if (this.len < PROTO_HEADER_SIZE) {
        if (this.candidateStartedAtMs === 0) this.candidateStartedAtMs = nowMs;
        break;
      }

      const ver = this.buf[2]!;
      const channel = this.buf[3]!;
      const flags = this.buf[4]!;
      const seq = this.buf[5]! | (this.buf[6]! << 8);
      const payloadLen = this.buf[7]! | (this.buf[8]! << 8);

      if (!validateFrameHeader(ver, channel, flags, payloadLen)) {
        this.stats.badHeaders++;
        this.discardPrefix(1);
        this.candidateStartedAtMs = 0;
        continue;
      }

      const totalLen = PROTO_OVERHEAD + payloadLen;
      if (this.len < totalLen) {
        if (this.candidateStartedAtMs === 0) this.candidateStartedAtMs = nowMs;
        break;
      }

      const expectedCrc = this.buf[PROTO_HEADER_SIZE + payloadLen]! |
        (this.buf[PROTO_HEADER_SIZE + payloadLen + 1]! << 8);
      const actualCrc = crc16CcittFalse(this.buf, 2, PROTO_HEADER_SIZE + payloadLen);

      if (actualCrc !== expectedCrc) {
        this.stats.crcErrors++;
        this.discardPrefix(1);
        this.candidateStartedAtMs = 0;
        continue;
      }

      // Valid complete frame!
      const payload = this.buf.slice(PROTO_HEADER_SIZE, PROTO_HEADER_SIZE + payloadLen);
      frames.push({
        ver,
        channel: channel as ChannelId,
        flags,
        seq,
        payload,
      });
      this.stats.framesOk++;
      this.discardPrefix(totalLen);
      this.candidateStartedAtMs = 0;
    }

    return frames;
  }
}

export class SeqTracker {
  private readonly seqs = new Map<number, number>();

  next(channel: ChannelId): number {
    const cur = this.seqs.get(channel) ?? 0;
    this.seqs.set(channel, (cur + 1) & 0xffff);
    return cur;
  }

  reset(): void {
    this.seqs.clear();
  }
}
