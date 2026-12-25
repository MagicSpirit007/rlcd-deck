/**
 * Generates shared cross-language golden test vectors in protocol/fixtures/
 * so both TypeScript (companion) and C (ESP32-S3 firmware) validate identical bytes.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Channel,
  DisplayFlags,
  crc16CcittFalse,
  crc32IsoHdlc,
  encodeFrame,
  packbitsEncode,
  packbitsDecode,
  ST7305_FRAME_BYTES,
} from "../transport/protocol.js";
import {
  buildCalibrationPattern,
  createWhiteFrame,
  setPixelLandscape,
  setPixelPortrait,
} from "../renderer/st7305.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, "../../../protocol/fixtures");

function toHex(buf: Uint8Array): string {
  return Array.from(buf)
    .map((b) => b.toString(16).padStart(2, "0").toUpperCase())
    .join(" ");
}

function main(): void {
  fs.mkdirSync(FIXTURES_DIR, { recursive: true });

  // 1. CRC-16/CCITT-FALSE and CRC-32/ISO-HDLC vectors
  const checkStr = new TextEncoder().encode("123456789");
  const okPayload = new TextEncoder().encode("OK");
  const okFrame = encodeFrame(Channel.LOG_TEXT, 0, 1, okPayload);

  // 2. Pixel mapping golden single-pixel vectors
  const pixelPoints = [
    { x: 0, y: 0, label: "top-left" },
    { x: 399, y: 0, label: "top-right" },
    { x: 0, y: 299, label: "bottom-left" },
    { x: 399, y: 299, label: "bottom-right" },
    { x: 1, y: 0, label: "x1-y0" },
    { x: 0, y: 1, label: "x0-y1" },
    { x: 123, y: 234, label: "interior" },
  ].map(({ x, y, label }) => {
    const px = 299 - y;
    const py = x;
    const idx = (py >>> 1) * 75 + (px >>> 2);
    const bit = 7 - (((px & 3) << 1) | (py & 1));
    const fb = createWhiteFrame();
    setPixelLandscape(fb, x, y, false);
    const fbCheck = createWhiteFrame();
    setPixelPortrait(fbCheck, px, py, false);
    if (fb[idx] !== fbCheck[idx]) {
      throw new Error("Landscape/portrait mapping mismatch");
    }
    return {
      label,
      x,
      y,
      portraitX: px,
      portraitY: py,
      byteIndex: idx,
      bitPosition: bit,
      byteValueAfterClear: fb[idx]!,
    };
  });

  // 3. Calibration pattern binary + PackBits encoded binary
  const calRaw = buildCalibrationPattern();
  const calPacked = packbitsEncode(calRaw);
  const calUnpacked = packbitsDecode(calPacked, ST7305_FRAME_BYTES);
  if (!calUnpacked || Buffer.compare(calRaw, calUnpacked) !== 0) {
    throw new Error("Calibration pattern PackBits round-trip mismatch");
  }
  const calRawCrc32 = crc32IsoHdlc(calRaw);
  const calPackedFrame = encodeFrame(Channel.DISPLAY_FRAME, DisplayFlags.PACKBITS, 7, calPacked);

  fs.writeFileSync(path.join(FIXTURES_DIR, "calibration_400x300.raw.bin"), calRaw);
  fs.writeFileSync(path.join(FIXTURES_DIR, "calibration_400x300.packbits.bin"), calPacked);

  // 4. Malformed / resync stream fixture:
  //    [boot text garbage] + [bogus header AA 55 FF 99 ...] + [corrupted CRC frame whose payload embeds real frame] + [frame with AA 55 inside payload]
  const bootGarbage = new TextEncoder().encode("ESP-ROM:esp32s3-20210327\r\nboot:0x8\r\n");
  const badHeader = new Uint8Array([0xaa, 0x55, 0x02, 0x99, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00]);
  const realFrame1 = encodeFrame(
    Channel.CTRL_JSON,
    0,
    42,
    new TextEncoder().encode('{"type":"heartbeat","link_id":"m0"}'),
  );
  // Construct a corrupted LOG_TEXT frame whose payload contains realFrame1, then corrupt outer CRC
  const badOuter = encodeFrame(Channel.LOG_TEXT, 0, 99, realFrame1);
  badOuter[badOuter.length - 1] = badOuter[badOuter.length - 1]! ^ 0xff; // break outer CRC
  // Valid frame containing literal AA 55 inside its payload
  const frameWithEmbeddedMagic = encodeFrame(
    Channel.LOG_TEXT,
    0,
    43,
    new Uint8Array([0x41, 0xaa, 0x55, 0x01, 0x06, 0x00, 0x42]),
  );

  const resyncStream = new Uint8Array(
    bootGarbage.length + badHeader.length + badOuter.length + frameWithEmbeddedMagic.length,
  );
  let off = 0;
  for (const part of [bootGarbage, badHeader, badOuter, frameWithEmbeddedMagic]) {
    resyncStream.set(part, off);
    off += part.length;
  }
  fs.writeFileSync(path.join(FIXTURES_DIR, "resync_stream.bin"), resyncStream);

  // 5. Master golden JSON manifest
  const manifest = {
    schemaVersion: 1,
    protocolVersion: 1,
    crc16Check123456789Hex: `0x${crc16CcittFalse(checkStr).toString(16).toUpperCase().padStart(4, "0")}`,
    crc32Check123456789Hex: `0x${crc32IsoHdlc(checkStr).toString(16).toUpperCase().padStart(8, "0")}`,
    logOkFrameHex: toHex(okFrame),
    pixelMappingVectors: pixelPoints,
    calibrationPattern: {
      rawFile: "calibration_400x300.raw.bin",
      rawBytes: calRaw.length,
      rawCrc32Hex: `0x${calRawCrc32.toString(16).toUpperCase().padStart(8, "0")}`,
      packbitsFile: "calibration_400x300.packbits.bin",
      packbitsBytes: calPacked.length,
      packbitsWireBytes: calPackedFrame.length,
      packbitsFrameSeq: 7,
      packbitsFrameCrc16Hex: `0x${(
        calPackedFrame[calPackedFrame.length - 2]! |
        (calPackedFrame[calPackedFrame.length - 1]! << 8)
      )
        .toString(16)
        .toUpperCase()
        .padStart(4, "0")}`,
    },
    resyncStream: {
      file: "resync_stream.bin",
      totalBytes: resyncStream.length,
      expectedFrames: [
        { channel: Channel.CTRL_JSON, flags: 0, seq: 42, payloadUtf8: '{"type":"heartbeat","link_id":"m0"}' },
        { channel: Channel.LOG_TEXT, flags: 0, seq: 43, payloadHex: "41 AA 55 01 06 00 42" },
      ],
    },
  };

  fs.writeFileSync(
    path.join(FIXTURES_DIR, "protocol_v1_vectors.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8",
  );

  console.log("Generated protocol fixtures in:", FIXTURES_DIR);
  console.log("  logOkFrameHex:", manifest.logOkFrameHex);
  console.log("  calibration raw/packed:", calRaw.length, "/", calPacked.length, "bytes");
  console.log("  resync_stream.bin:", resyncStream.length, "bytes");
}

main();
