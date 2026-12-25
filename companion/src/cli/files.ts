import { readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { CliError, requireInput } from "./protocol.js";

export async function readJson(file: string): Promise<unknown> {
  const info = await stat(file);
  requireInput(info.isFile() && info.size <= 1024 * 1024, "请指定不超过 1 MiB 的 UTF-8 JSON 文件");
  const raw = await readFile(file, "utf8");
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw new CliError("INVALID_INPUT", "无法解析 JSON 文件 " + file);
  }
}

export async function outputFile(file: string, data: string | Buffer, dryRun: boolean, force: boolean) {
  const output = resolve(file);
  try {
    if (!dryRun) await writeFile(output, data, { flag: force ? "w" : "wx" });
    else if (!force && await stat(output).catch(e => {
      if (e.code !== "ENOENT") throw e;
      return null;
    })) throw new CliError("FILE_EXISTS", "文件已存在，覆盖请指定 --force");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new CliError("FILE_EXISTS", "文件已存在，覆盖请指定 --force");
    throw e;
  }
  return { output, written: !dryRun, bytes: Buffer.byteLength(data) };
}
