import { createCanvas } from "@napi-rs/canvas";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DECK_ICON_PATH, DECK_MARK } from "../src/renderer/mark.js";

// Run with npm run icon. PNG-compressed ICO entries use individually snapped
// edges at each DPI so the shell and both eyes stay sharp at tray size.
const sizes = [16, 20, 24, 28, 32, 40, 48, 64, 128, 256];
const dir = Buffer.alloc(6 + 16 * sizes.length);
dir.writeUInt16LE(1, 2);
dir.writeUInt16LE(sizes.length, 4);
let offset = dir.length;
const images = sizes.map((size, index) => {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext("2d");
  const edge = (i: number) => Math.round(i * size / DECK_MARK.length);
  DECK_MARK.forEach((row, y) => {
    [...row].forEach((cell, x) => {
      if (cell === ".") return;
      ctx.fillStyle = cell === "#" ? "#151716" : "#ffffff";
      ctx.fillRect(edge(x), edge(y), edge(x + 1) - edge(x), edge(y + 1) - edge(y));
    });
  });
  const png = canvas.toBuffer("image/png");
  const i = 6 + index * 16;
  dir[i] = dir[i + 1] = size % 256;
  dir.writeUInt16LE(1, i + 4);
  dir.writeUInt16LE(32, i + 6);
  dir.writeUInt32LE(png.length, i + 8);
  dir.writeUInt32LE(offset, i + 12);
  offset += png.length;
  return png;
});
mkdirSync(dirname(DECK_ICON_PATH), { recursive: true });
writeFileSync(DECK_ICON_PATH, Buffer.concat([dir, ...images]));
