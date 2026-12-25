import { describe, it, expect } from "vitest";
import {
  Channel,
  DisplayFlags,
  FrameParser,
  ST7305_FRAME_BYTES,
  crc16CcittFalse,
  crc32IsoHdlc,
  encodeDisplayFrame,
  encodeFrame,
  packbitsDecode,
  packbitsEncode,
} from "../src/transport/protocol.js";
import {
  buildCalibrationPattern,
  createWhiteFrame,
  getPixelLandscape,
  rgbaToSt7305,
  setPixelLandscape,
  st7305ToRgba,
} from "../src/renderer/st7305.js";

describe("Protocol v1 CRC and framing", () => {
  it("matches CRC-16/CCITT-FALSE golden check 0x29B1 for 123456789", () => {
    const bytes = new TextEncoder().encode("123456789");
    expect(crc16CcittFalse(bytes)).toBe(0x29b1);
    expect(crc32IsoHdlc(bytes)).toBe(0xcbf43926);
  });

  it("matches DEVELOPMENT_PLAN.md LOG_TEXT OK exact byte sequence", () => {
    const frame = encodeFrame(Channel.LOG_TEXT, 0, 1, new TextEncoder().encode("OK"));
    const hex = Array.from(frame)
      .map((b) => b.toString(16).toUpperCase().padStart(2, "0"))
      .join(" ");
    expect(hex).toBe("AA 55 01 06 00 01 00 02 00 4F 4B 0F 3F");
  });

  it("handles segmented arrival, concatenated frames, embedded AA 55, bad headers, and bad CRCs", () => {
    const f1 = encodeFrame(Channel.CTRL_JSON, 0, 10, new TextEncoder().encode('{"ok":1}'));
    const f2 = encodeFrame(
      Channel.LOG_TEXT,
      0,
      11,
      new Uint8Array([0xaa, 0x55, 0x01, 0x06, 0x00, 0x99]),
    );
    const badOuter = encodeFrame(Channel.LOG_TEXT, 0, 99, f1);
    badOuter[badOuter.length - 1] = badOuter[badOuter.length - 1]! ^ 0x01;

    const garbage = new TextEncoder().encode("ESP-ROM boot log\r\n");
    const bogusHdr = new Uint8Array([0xaa, 0x55, 0x01, 0xff, 0x00, 0x00, 0x00, 0x05, 0x00]);
    const stream = new Uint8Array(
      garbage.length + bogusHdr.length + badOuter.length + f2.length,
    );
    let off = 0;
    for (const part of [garbage, bogusHdr, badOuter, f2]) {
      stream.set(part, off);
      off += part.length;
    }

    // Feed 1 byte at a time
    const parser = new FrameParser(500);
    const out = [];
    for (let i = 0; i < stream.length; i++) {
      out.push(...parser.feed(stream.subarray(i, i + 1), 1000));
    }

    expect(out.length).toBe(2);
    expect(out[0]!.channel).toBe(Channel.CTRL_JSON);
    expect(out[0]!.seq).toBe(10);
    expect(new TextDecoder().decode(out[0]!.payload)).toBe('{"ok":1}');
    expect(out[1]!.channel).toBe(Channel.LOG_TEXT);
    expect(out[1]!.seq).toBe(11);
    expect(Array.from(out[1]!.payload)).toEqual([0xaa, 0x55, 0x01, 0x06, 0x00, 0x99]);
    expect(parser.stats.badHeaders).toBeGreaterThanOrEqual(1);
    expect(parser.stats.crcErrors).toBeGreaterThanOrEqual(1);
  });

  it("recovers from truncated candidate frame after timeout", () => {
    const parser = new FrameParser(200);
    // Start a valid-looking 4000-byte CTRL_JSON header, then stall, then real frame arrives later
    const truncated = new Uint8Array([0xaa, 0x55, 0x01, 0x05, 0x00, 0x01, 0x00, 0xa0, 0x0f, 0x7b]);
    const real = encodeFrame(Channel.LOG_TEXT, 0, 2, new TextEncoder().encode("HI"));

    expect(parser.feed(truncated, 1000)).toHaveLength(0);
    // Feed real frame after timeout
    const recovered = parser.feed(real, 1300);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.seq).toBe(2);
    expect(new TextDecoder().decode(recovered[0]!.payload)).toBe("HI");
    expect(parser.stats.timeouts).toBe(1);
  });
});

describe("PackBits strict codec", () => {
  it("round-trips all-white, calibration pattern, and random incompressible frames", () => {
    const white = createWhiteFrame();
    const whiteEnc = packbitsEncode(white);
    expect(whiteEnc.length).toBeLessThan(300);
    expect(packbitsDecode(whiteEnc, ST7305_FRAME_BYTES)).toEqual(white);

    const cal = buildCalibrationPattern();
    const calEnc = packbitsEncode(cal);
    expect(calEnc.length).toBeLessThan(ST7305_FRAME_BYTES);
    expect(packbitsDecode(calEnc, ST7305_FRAME_BYTES)).toEqual(cal);

    // Worst-case alternating bytes -> encodeDisplayFrame falls back to RAW
    const incompressible = new Uint8Array(ST7305_FRAME_BYTES);
    for (let i = 0; i < incompressible.length; i++) {
      incompressible[i] = (i * 73 + 19) & 0xff;
    }
    const disp = encodeDisplayFrame(5, incompressible, true);
    expect(disp.compressed).toBe(false);
    expect(disp.wire[4]).toBe(DisplayFlags.RAW);
    expect(disp.payloadBytes).toBe(ST7305_FRAME_BYTES);
  });

  it("rejects truncated, overflowing, or under-length PackBits streams", () => {
    // Truncated literal
    expect(packbitsDecode(new Uint8Array([0x05, 0xaa, 0xbb]), 10)).toBeNull();
    // Truncated run
    expect(packbitsDecode(new Uint8Array([0xff]), 10)).toBeNull();
    // Output overflow
    expect(packbitsDecode(new Uint8Array([0x81, 0xff]), 10)).toBeNull(); // repeat 128 > 10
    // Under-length output
    expect(packbitsDecode(new Uint8Array([0xfe, 0xff]), 10)).toBeNull(); // 3 != 10
    // NOP (0x80) allowed
    expect(packbitsDecode(new Uint8Array([0x80, 0xf7, 0xaa, 0x80]), 10)).toEqual(
      new Uint8Array(10).fill(0xaa),
    );
  });
});

describe("ST7305 landscape 400x300 pixel mapping", () => {
  it("packs and unpacks all 4 corners and RGBA round-trip accurately", () => {
    const fb = createWhiteFrame();
    setPixelLandscape(fb, 0, 0, false);
    setPixelLandscape(fb, 399, 0, false);
    setPixelLandscape(fb, 0, 299, false);
    setPixelLandscape(fb, 399, 299, false);

    expect(getPixelLandscape(fb, 0, 0)).toBe(false);
    expect(getPixelLandscape(fb, 399, 0)).toBe(false);
    expect(getPixelLandscape(fb, 0, 299)).toBe(false);
    expect(getPixelLandscape(fb, 399, 299)).toBe(false);
    expect(getPixelLandscape(fb, 1, 0)).toBe(true);
    expect(getPixelLandscape(fb, 0, 1)).toBe(true);

    // Verify exact portrait coordinates: (0,0) -> (299,0) -> idx=74, bit=1
    expect(fb[74]).toBe(0xff & ~(1 << 1));

    const cal = buildCalibrationPattern();
    const rgba = st7305ToRgba(cal);
    const repacked = rgbaToSt7305(rgba, 128);
    expect(repacked).toEqual(cal);
  });
});
