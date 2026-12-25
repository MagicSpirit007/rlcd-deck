import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { pinyin } from "pinyin-pro";
import type { KwsKeywordEntry, KwsSettings, KwsStatusSnapshot } from "./types.js";
import { BOARD_AUDIO_SAMPLE_RATE } from "./audio-codec.js";

const require = createRequire(import.meta.url);
const LEXICON_CACHE = new Map<string, KwsLexicon>();

const KWS_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const sherpa = require(workerData.sherpaEntry);

let spotter = null;
let stream = null;
let accumNs = 0;
let windowAudioSec = 0;
let windowSamples = 0;

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'reload') {
    try {
      const candidateSpotter = new sherpa.KeywordSpotter({
        featConfig: { sampleRate: msg.sampleRate, featureDim: 80 },
        modelConfig: {
          transducer: {
            encoder: msg.encoder,
            decoder: msg.decoder,
            joiner: msg.joiner,
          },
          tokens: msg.tokens,
          numThreads: msg.numThreads,
          provider: 'cpu',
          debug: 0,
        },
        maxActivePaths: 4,
        numTrailingBlanks: 1,
        keywordsScore: msg.keywordsScore,
        keywordsThreshold: msg.keywordsThreshold,
        keywordsFile: msg.keywordsFile,
      });
      const candidateStream = candidateSpotter.createStream();
      spotter = candidateSpotter;
      stream = candidateStream;
      parentPort.postMessage({ type: 'reload_ack', reqId: msg.reqId, ok: true });
    } catch (err) {
      parentPort.postMessage({
        type: 'reload_ack',
        reqId: msg.reqId,
        ok: false,
        error: err && err.message ? String(err.message) : String(err),
      });
    }
    return;
  }

  if (msg.type === 'reset') {
    if (spotter && stream) {
      try { spotter.reset(stream); } catch {}
    }
    return;
  }

  if (msg.type === 'feed') {
    if (!spotter || !stream || !msg.pcm) return;
    const pcm = new Uint8Array(msg.pcm);
    const sampleCount = pcm.byteLength >> 1;
    if (sampleCount <= 0) return;

    const samples = new Float32Array(sampleCount);
    const view = new DataView(pcm.buffer, pcm.byteOffset, sampleCount * 2);
    for (let i = 0; i < sampleCount; i++) {
      samples[i] = view.getInt16(i * 2, true) / 32768.0;
    }

    const t0 = process.hrtime.bigint();
    stream.acceptWaveform({ samples, sampleRate: msg.sampleRate });
    while (spotter.isReady(stream)) {
      spotter.decode(stream);
      const res = spotter.getResult(stream);
      const kw = (res && res.keyword ? String(res.keyword) : '').trim();
      if (kw) {
        spotter.reset(stream);
        parentPort.postMessage({
          type: 'detected',
          keyword: kw,
          tokens: Array.isArray(res.tokens) ? res.tokens : [],
        });
      }
    }
    const dtNs = Number(process.hrtime.bigint() - t0);
    accumNs += dtNs;
    windowSamples += sampleCount;
    windowAudioSec += sampleCount / msg.sampleRate;
    if (windowAudioSec >= 1.0) {
      const cpuPercent = Number((((accumNs / 1e9) / windowAudioSec) * 100).toFixed(2));
      parentPort.postMessage({
        type: 'telemetry',
        cpuPercent,
        samplesDelta: windowSamples,
      });
      accumNs = 0;
      windowAudioSec = 0;
      windowSamples = 0;
    }
  }
});
`;

function getCachedLexicon(tokensPath: string, enPhonePath: string): KwsLexicon {
  const key = `${tokensPath}|${enPhonePath}`;
  let lex = LEXICON_CACHE.get(key);
  if (!lex) {
    lex = new KwsLexicon(tokensPath, enPhonePath);
    LEXICON_CACHE.set(key, lex);
  }
  return lex;
}

export const PINNED_KWS_MODEL_NAME = "sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20";

const PINYIN_INITIALS = [
  "zh", "ch", "sh",
  "b", "p", "m", "f", "d", "t", "n", "l",
  "g", "k", "h", "j", "q", "x", "r", "z", "c", "s",
  "y", "w",
] as const;

export interface CompiledKeywordLine {
  phrase: string;
  label: string;
  tokens: string[];
  boost: number;
  threshold: number;
  line: string;
}

export interface KeywordCompileResult {
  ok: boolean;
  compiled: CompiledKeywordLine[];
  errors: string[];
}

export interface KwsDetectionEvent {
  keyword: string;
  rawKeyword: string;
  tokens: string[];
  timestampMs: number;
}

export interface KwsModelFiles {
  modelDir: string;
  encoder: string;
  decoder: string;
  joiner: string;
  tokens: string;
  enPhone: string;
}

/**
 * Resolves pinned `sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20` model files.
 * Prefers fast INT8 chunk-16 transducer weights (4.6 MB encoder, lowest PC CPU).
 */
export function resolveKwsModelFiles(modelDir: string): KwsModelFiles | null {
  if (!modelDir || !fs.existsSync(modelDir)) return null;
  const pick = (candidates: string[]): string | null => {
    for (const name of candidates) {
      const p = path.join(modelDir, name);
      if (fs.existsSync(p)) return p;
    }
    return null;
  };
  const encoder = pick([
    "encoder-epoch-13-avg-2-chunk-16-left-64.int8.onnx",
    "encoder-epoch-13-avg-2-chunk-8-left-64.int8.onnx",
    "encoder-epoch-13-avg-2-chunk-16-left-64.onnx",
    "encoder-epoch-13-avg-2-chunk-8-left-64.onnx",
  ]);
  const decoder = pick([
    "decoder-epoch-13-avg-2-chunk-16-left-64.onnx",
    "decoder-epoch-13-avg-2-chunk-8-left-64.onnx",
  ]);
  const joiner = pick([
    "joiner-epoch-13-avg-2-chunk-16-left-64.int8.onnx",
    "joiner-epoch-13-avg-2-chunk-8-left-64.int8.onnx",
    "joiner-epoch-13-avg-2-chunk-16-left-64.onnx",
    "joiner-epoch-13-avg-2-chunk-8-left-64.onnx",
  ]);
  const tokens = pick(["tokens.txt"]);
  const enPhone = pick(["en.phone"]);
  if (!encoder || !decoder || !joiner || !tokens || !enPhone) return null;
  return { modelDir, encoder, decoder, joiner, tokens, enPhone };
}

export function findDefaultKwsModelDir(dataDir?: string): string {
  const candidates = [
    process.env["RLCD_KWS_MODEL_DIR"] ?? "",
    dataDir ? path.join(dataDir, "models", PINNED_KWS_MODEL_NAME) : "",
    path.resolve(process.cwd(), "var", "models", PINNED_KWS_MODEL_NAME),
    path.resolve(process.cwd(), "companion", "var", "models", PINNED_KWS_MODEL_NAME),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (resolveKwsModelFiles(dir)) return dir;
  }
  return candidates[0] ?? "";
}

/**
 * Loads `tokens.txt` and `en.phone` from `sherpa-onnx-kws-zipformer-zh-en-3M`
 * and compiles Chinese/English wake phrases into verified `phone+ppinyin` lines.
 */
export class KwsLexicon {
  public readonly tokens: Set<string>;
  public readonly enPhones: Map<string, string[]>;

  constructor(tokensPath: string, enPhonePath: string) {
    this.tokens = new Set<string>();
    const rawTokens = fs.readFileSync(tokensPath, "utf8");
    for (const line of rawTokens.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const spaceIdx = trimmed.indexOf(" ");
      const tok = spaceIdx > 0 ? trimmed.slice(0, spaceIdx) : trimmed;
      if (tok && !tok.startsWith("<")) {
        this.tokens.add(tok);
      }
    }

    this.enPhones = new Map<string, string[]>();
    const rawPhones = fs.readFileSync(enPhonePath, "utf8");
    for (const line of rawPhones.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 2) continue;
      const rawWord = parts[0]!;
      // Strip CMUdict variant suffix like WORD(2) -> keep primary entry
      if (rawWord.includes("(")) continue;
      const word = rawWord.toUpperCase();
      if (!this.enPhones.has(word)) {
        this.enPhones.set(word, parts.slice(1));
      }
    }
  }

  /**
   * Splits a single toned pinyin syllable (from `pinyin-pro`) into exact `ppinyin` tokens
   * present in `tokens.txt` (matching sherpa-onnx `zh-en-3M` `test_wavs/keywords.txt`).
   */
  private splitPinyinToTokens(syl: string): string[] | null {
    const clean = syl.trim().normalize("NFC");
    if (!clean) return null;

    // Zero-initial syllables directly in tokens.txt (e.g. ér, ài, ān, ēn, ōu, à, ǎo...)
    if (this.tokens.has(clean)) {
      return [clean];
    }

    // Standard initial + toned final split
    for (const init of PINYIN_INITIALS) {
      if (clean.startsWith(init) && clean.length > init.length) {
        const fin = clean.slice(init.length);
        if (this.tokens.has(init) && this.tokens.has(fin)) {
          return [init, fin];
        }
        // Normalize rare ü variants (e.g., n/l + üe -> üè/üě, j/q/x/y + ü -> u)
        const finU = fin
          .replace(/ǖ/g, "ū")
          .replace(/ǘ/g, "ú")
          .replace(/ǚ/g, "ǔ")
          .replace(/ǜ/g, "ù")
          .replace(/ü/g, "u");
        if (finU !== fin && this.tokens.has(init) && this.tokens.has(finU)) {
          return [init, finU];
        }
      }
    }

    return null;
  }

  private convertHanziRun(run: string): { ok: true; tokens: string[] } | { ok: false; error: string } {
    const out: string[] = [];
    const sylls = pinyin(run, {
      toneType: "symbol",
      type: "array",
      nonZh: "consecutive",
      v: false,
    }) as string[];

    const chars = Array.from(run);
    if (sylls.length !== chars.length) {
      return { ok: false, error: `中文读音切分异常: "${run}"` };
    }

    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]!;
      const sy = (sylls[i] ?? "").trim();
      const toks = this.splitPinyinToTokens(sy);
      if (!toks) {
        return {
          ok: false,
          error: `汉字 "${ch}"（读音 "${sy || "?"}"）无法映射到模型 tokens.txt`,
        };
      }
      out.push(...toks);
    }
    return { ok: true, tokens: out };
  }

  private convertEnglishWord(word: string): { ok: true; tokens: string[] } | { ok: false; error: string } {
    const upper = word.toUpperCase();
    const phones = this.enPhones.get(upper);
    if (!phones || phones.length === 0) {
      return {
        ok: false,
        error: `英文词 "${word}" 不在 en.phone 词典中（OOV），请更换标准英文词或提供自定义音素`,
      };
    }
    for (const p of phones) {
      if (!this.tokens.has(p)) {
        return {
          ok: false,
          error: `英文词 "${word}" 音素 "${p}" 不在 tokens.txt 中`,
        };
      }
    }
    return { ok: true, tokens: [...phones] };
  }

  compileEntry(
    entry: KwsKeywordEntry,
    defaultBoost = 1.5,
    defaultThreshold = 0.35,
  ): { ok: true; compiled: CompiledKeywordLine } | { ok: false; error: string } {
    const phrase = (entry.phrase ?? "").trim();
    const customTokens = (entry.customTokens ?? "").trim();
    if (!phrase && !customTokens) {
      return { ok: false, error: "唤醒词不能为空" };
    }

    const boost = entry.boost ?? defaultBoost;
    const threshold = entry.threshold ?? defaultThreshold;
    if (!Number.isFinite(boost) || boost < -10 || boost > 20) {
      return { ok: false, error: `唤醒词 "${phrase}" 的 boost (${boost}) 超出范围 [-10, 20]` };
    }
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
      return { ok: false, error: `唤醒词 "${phrase}" 的 threshold (${threshold}) 超出范围 (0, 1]` };
    }

    const label = (entry.label ?? phrase).trim().replace(/\s+/g, "_").replace(/@/g, "") || "WAKE";
    let tokens: string[] = [];

    if (customTokens) {
      const parts = customTokens.split(/\s+/).filter(Boolean);
      if (parts.length < 2) {
        return { ok: false, error: `自定义音素 "${customTokens}" 长度不足（至少 2 个 token）` };
      }
      for (const tok of parts) {
        if (!this.tokens.has(tok)) {
          return { ok: false, error: `自定义音素 "${tok}" 不在模型 tokens.txt 中` };
        }
      }
      tokens = parts;
    } else {
      // Parse mixed Chinese Hanzi + English words; reject digits/symbols with no pronunciation
      const segRegex = /([\u4e00-\u9fff]+)|([A-Za-z][A-Za-z'.-]*)|(\s+)|(.)/gu;
      let match: RegExpExecArray | null;
      while ((match = segRegex.exec(phrase)) !== null) {
        const [, zh, en, ws, other] = match;
        if (ws) continue;
        if (zh) {
          const r = this.convertHanziRun(zh);
          if (!r.ok) return r;
          tokens.push(...r.tokens);
        } else if (en) {
          const r = this.convertEnglishWord(en);
          if (!r.ok) return r;
          tokens.push(...r.tokens);
        } else if (other) {
          return {
            ok: false,
            error: `唤醒词 "${phrase}" 包含无法发声的字符 "${other}"（仅支持中文汉字与标准英文词）`,
          };
        }
      }
    }

    if (tokens.length < 2) {
      return { ok: false, error: `唤醒词 "${phrase}" 音素过短（需至少 2 个音素，防止误唤醒）` };
    }

    const line = `${tokens.join(" ")} :${boost.toFixed(2)} #${threshold.toFixed(2)} @${label}`;
    return {
      ok: true,
      compiled: { phrase: phrase || label, label, tokens, boost, threshold, line },
    };
  }

  compileAll(
    entries: KwsKeywordEntry[],
    defaultBoost = 1.5,
    defaultThreshold = 0.35,
  ): KeywordCompileResult {
    if (!Array.isArray(entries) || entries.length === 0) {
      return { ok: false, compiled: [], errors: ["唤醒词列表不能为空（至少配置 1 条有效唤醒词）"] };
    }
    const compiled: CompiledKeywordLine[] = [];
    const errors: string[] = [];
    for (const e of entries) {
      const r = this.compileEntry(e, defaultBoost, defaultThreshold);
      if (r.ok) compiled.push(r.compiled);
      else errors.push(r.error);
    }
    if (errors.length > 0) {
      return { ok: false, compiled: [], errors };
    }
    return { ok: true, compiled, errors: [] };
  }
}

interface NativeKwsSpotter {
  createStream(): NativeKwsStream;
  isReady(stream: NativeKwsStream): boolean;
  decode(stream: NativeKwsStream): void;
  reset(stream: NativeKwsStream): void;
  getResult(stream: NativeKwsStream): { keyword?: string; tokens?: string[]; timestamps?: number[] };
}

interface NativeKwsStream {
  acceptWaveform(obj: { samples: Float32Array; sampleRate: number }): void;
  inputFinished(): void;
}

export interface KwsEngineOptions {
  dataDir: string;
  initialSettings: KwsSettings;
  numThreads?: number;
}

/**
 * Local offline Chinese + English Keyword Spotter backed by `sherpa-onnx-node`.
 *
 * Guarantees (DEVELOPMENT_PLAN.md §6 M3b):
 *  - Validates OOV English words, unmapped Chinese pronunciations, and empty inputs BEFORE loading.
 *  - Atomic hot-reload: builds candidate `KeywordSpotter` first; if loading fails, the previous
 *    active spotter & wake words remain completely intact and operational!
 *  - Measures real PC CPU utilization of KWS decoding.
 */
export class KwsEngine extends EventEmitter {
  private readonly dataDir: string;
  private readonly numThreads: number;

  private settings: KwsSettings;
  private modelFiles: KwsModelFiles | null = null;
  private lexicon: KwsLexicon | null = null;
  private spotter: NativeKwsSpotter | null = null;
  private stream: NativeKwsStream | null = null;
  private worker: Worker | null = null;
  private workerLoaded = false;
  private workerReqSeq = 0;
  private pendingWorkerReloads = new Map<
    number,
    { resolve: (res: { ok: boolean; error?: string }) => void }
  >();
  private activeKeywords: CompiledKeywordLine[] = [];

  private detections = 0;
  private lastDetectedKeyword: string | null = null;
  private lastDetectedAt: number | null = null;
  private lastError?: string;

  // CPU & processed audio telemetry
  private processedSamples = 0;
  private cpuAccumUs = 0;
  private cpuWindowAudioSec = 0;
  private lastCpuPercent = 0;
  private lastTriggerAtMs = 0;

  constructor(options: KwsEngineOptions) {
    super();
    this.dataDir = options.dataDir;
    this.numThreads = Math.max(1, Math.min(4, options.numThreads ?? 1));
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.settings = structuredClone(options.initialSettings);
    if (!this.settings.modelDir) {
      this.settings.modelDir = findDefaultKwsModelDir(this.dataDir);
    }
  }

  getSettings(): KwsSettings {
    return structuredClone(this.settings);
  }

  isLoaded(): boolean {
    return this.workerLoaded || (this.spotter !== null && this.stream !== null);
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const sherpaEntry = require.resolve("sherpa-onnx-node");
    const w = new Worker(KWS_WORKER_SOURCE, {
      eval: true,
      workerData: { sherpaEntry },
    });
    w.unref?.();
    w.on("message", (msg: Record<string, unknown>) => {
      if (msg["type"] === "reload_ack") {
        const reqId = Number(msg["reqId"] ?? 0);
        const p = this.pendingWorkerReloads.get(reqId);
        if (p) {
          this.pendingWorkerReloads.delete(reqId);
          p.resolve({
            ok: msg["ok"] === true,
            error: typeof msg["error"] === "string" ? msg["error"] : undefined,
          });
        }
        return;
      }
      if (msg["type"] === "telemetry") {
        if (typeof msg["cpuPercent"] === "number") {
          this.lastCpuPercent = msg["cpuPercent"];
        }
        if (typeof msg["samplesDelta"] === "number") {
          this.processedSamples += msg["samplesDelta"];
        }
        return;
      }
      if (msg["type"] === "detected") {
        const kw = typeof msg["keyword"] === "string" ? msg["keyword"].trim() : "";
        if (!kw) return;
        const now = Date.now();
        if (now - this.lastTriggerAtMs >= Math.max(0, this.settings.cooldownMs)) {
          this.lastTriggerAtMs = now;
          this.detections += 1;
          this.lastDetectedKeyword = kw;
          this.lastDetectedAt = now;
          const ev: KwsDetectionEvent = {
            keyword: kw,
            rawKeyword: kw,
            tokens: Array.isArray(msg["tokens"]) ? (msg["tokens"] as string[]) : [],
            timestampMs: now,
          };
          this.emit("detected", ev);
          this.emit("changed");
        }
      }
    });
    w.on("error", (err: unknown) => {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.lastError = `KWS 工作线程异常: ${errMsg}`;
      for (const [id, p] of this.pendingWorkerReloads) {
        this.pendingWorkerReloads.delete(id);
        p.resolve({ ok: false, error: errMsg });
      }
      this.worker = null;
      this.workerLoaded = false;
      this.emit("changed");
    });
    w.on("exit", () => {
      for (const [id, p] of this.pendingWorkerReloads) {
        this.pendingWorkerReloads.delete(id);
        p.resolve({ ok: false, error: "worker_exited" });
      }
      if (this.worker === w) {
        this.worker = null;
        this.workerLoaded = false;
      }
    });
    this.worker = w;
    return w;
  }

  dispose(): void {
    const w = this.worker;
    this.worker = null;
    this.workerLoaded = false;
    for (const [id, p] of this.pendingWorkerReloads) {
      this.pendingWorkerReloads.delete(id);
      p.resolve({ ok: false, error: "disposed" });
    }
    if (w) {
      void w.terminate().catch(() => {});
    }
  }

  getLexicon(): KwsLexicon | null {
    if (!this.lexicon) {
      const files = resolveKwsModelFiles(this.settings.modelDir || findDefaultKwsModelDir(this.dataDir));
      if (files) {
        this.modelFiles = files;
        this.lexicon = getCachedLexicon(files.tokens, files.enPhone);
      }
    }
    return this.lexicon;
  }

  /**
   * Non-blocking off-main-thread atomic hot-reload via Node `worker_threads`.
   * Keeps USB heartbeats (500 ms) and M2 display frame pumping completely unblocked during ONNX model loading.
   */
  async reloadConfigAsync(
    patch: Partial<KwsSettings>,
    overrideModelDir?: string,
  ): Promise<{ ok: boolean; errors: string[]; status: KwsStatusSnapshot }> {
    const candidateSettings: KwsSettings = {
      ...this.settings,
      ...patch,
      modelDir: overrideModelDir ?? patch.modelDir ?? this.settings.modelDir ?? findDefaultKwsModelDir(this.dataDir),
      keywords: patch.keywords !== undefined ? structuredClone(patch.keywords) : structuredClone(this.settings.keywords),
    };

    // Fast path: purely disabling KWS never needs to block or reload ONNX weights
    if (patch.enabled === false && patch.keywords === undefined && overrideModelDir === undefined) {
      this.settings.enabled = false;
      this.resetStream();
      this.emit("changed");
      return { ok: true, errors: [], status: this.getStatus() };
    }

    const resolvedDir = candidateSettings.modelDir || findDefaultKwsModelDir(this.dataDir);
    const files = resolveKwsModelFiles(resolvedDir);
    if (!files) {
      const err = `未找到 ${PINNED_KWS_MODEL_NAME} 模型文件（目录: ${resolvedDir || "未设置"}）`;
      this.lastError = err;
      this.emit("changed");
      return { ok: false, errors: [err], status: this.getStatus() };
    }

    let lex: KwsLexicon;
    try {
      lex =
        this.lexicon && this.modelFiles?.modelDir === files.modelDir
          ? this.lexicon
          : getCachedLexicon(files.tokens, files.enPhone);
    } catch (e) {
      const err = `词典加载失败: ${e instanceof Error ? e.message : String(e)}`;
      this.lastError = err;
      this.emit("changed");
      return { ok: false, errors: [err], status: this.getStatus() };
    }

    const compiledRes = lex.compileAll(
      candidateSettings.keywords,
      candidateSettings.defaultBoost,
      candidateSettings.defaultThreshold,
    );
    if (!compiledRes.ok) {
      this.lastError = compiledRes.errors.join("; ");
      this.emit("changed");
      return { ok: false, errors: compiledRes.errors, status: this.getStatus() };
    }

    const stagingPath = path.join(this.dataDir, `kws-keywords.staging-${process.pid}-${Date.now()}.txt`);
    const activePath = path.join(this.dataDir, "kws-keywords.active.txt");
    const fileContent = compiledRes.compiled.map((c) => c.line).join("\n") + "\n";

    try {
      fs.writeFileSync(stagingPath, fileContent, "utf8");
      const w = this.ensureWorker();
      const reqId = ++this.workerReqSeq;
      const ack = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
        this.pendingWorkerReloads.set(reqId, { resolve });
        w.postMessage({
          type: "reload",
          reqId,
          sampleRate: BOARD_AUDIO_SAMPLE_RATE,
          encoder: files.encoder,
          decoder: files.decoder,
          joiner: files.joiner,
          tokens: files.tokens,
          numThreads: this.numThreads,
          keywordsScore: candidateSettings.defaultBoost,
          keywordsThreshold: candidateSettings.defaultThreshold,
          keywordsFile: stagingPath,
        });
      });
      if (!ack.ok) {
        throw new Error(ack.error ?? "worker_reload_failed");
      }

      fs.renameSync(stagingPath, activePath);
      this.modelFiles = files;
      this.lexicon = lex;
      this.workerLoaded = true;
      this.activeKeywords = compiledRes.compiled;
      this.settings = { ...candidateSettings, modelDir: files.modelDir };
      this.lastError = undefined;
      this.emit("changed");
      return { ok: true, errors: [], status: this.getStatus() };
    } catch (err) {
      try {
        if (fs.existsSync(stagingPath)) fs.unlinkSync(stagingPath);
      } catch {
        // ignore
      }
      const msg = `KWS 模型热更新失败（已保留原唤醒词）: ${err instanceof Error ? err.message : String(err)}`;
      this.lastError = msg;
      this.emit("changed");
      return { ok: false, errors: [msg], status: this.getStatus() };
    }
  }

  /**
   * Initializes or hot-reloads KWS keywords atomically.
   * On validation or native model load failure, preserves the PREVIOUS active spotter intact!
   */
  reloadConfig(
    patch: Partial<KwsSettings>,
    overrideModelDir?: string,
  ): { ok: boolean; errors: string[]; status: KwsStatusSnapshot } {
    const candidateSettings: KwsSettings = {
      ...this.settings,
      ...patch,
      modelDir: overrideModelDir ?? patch.modelDir ?? this.settings.modelDir ?? findDefaultKwsModelDir(this.dataDir),
      keywords: patch.keywords !== undefined ? structuredClone(patch.keywords) : structuredClone(this.settings.keywords),
    };

    const resolvedDir = candidateSettings.modelDir || findDefaultKwsModelDir(this.dataDir);
    const files = resolveKwsModelFiles(resolvedDir);
    if (!files) {
      const err = `未找到 ${PINNED_KWS_MODEL_NAME} 模型文件（目录: ${resolvedDir || "未设置"}）`;
      this.lastError = err;
      // If user only toggled enabled=false, allow disabling cleanly even without model files
      if (patch.enabled === false && patch.keywords === undefined && overrideModelDir === undefined) {
        this.settings.enabled = false;
        this.emit("changed");
        return { ok: true, errors: [], status: this.getStatus() };
      }
      this.emit("changed");
      return { ok: false, errors: [err], status: this.getStatus() };
    }

    let lex: KwsLexicon;
    try {
      lex =
        this.lexicon && this.modelFiles?.modelDir === files.modelDir
          ? this.lexicon
          : getCachedLexicon(files.tokens, files.enPhone);
    } catch (e) {
      const err = `词典加载失败: ${e instanceof Error ? e.message : String(e)}`;
      this.lastError = err;
      this.emit("changed");
      return { ok: false, errors: [err], status: this.getStatus() };
    }

    const compiledRes = lex.compileAll(
      candidateSettings.keywords,
      candidateSettings.defaultBoost,
      candidateSettings.defaultThreshold,
    );
    if (!compiledRes.ok) {
      this.lastError = compiledRes.errors.join("; ");
      this.emit("changed");
      return { ok: false, errors: compiledRes.errors, status: this.getStatus() };
    }

    const stagingPath = path.join(this.dataDir, `kws-keywords.staging-${process.pid}-${Date.now()}.txt`);
    const activePath = path.join(this.dataDir, "kws-keywords.active.txt");
    const fileContent = compiledRes.compiled.map((c) => c.line).join("\n") + "\n";

    try {
      fs.writeFileSync(stagingPath, fileContent, "utf8");
      const sherpa = require("sherpa-onnx-node") as {
        KeywordSpotter: new (cfg: Record<string, unknown>) => NativeKwsSpotter;
      };
      const candidateSpotter = new sherpa.KeywordSpotter({
        featConfig: {
          sampleRate: BOARD_AUDIO_SAMPLE_RATE,
          featureDim: 80,
        },
        modelConfig: {
          transducer: {
            encoder: files.encoder,
            decoder: files.decoder,
            joiner: files.joiner,
          },
          tokens: files.tokens,
          numThreads: this.numThreads,
          provider: "cpu",
          debug: 0,
        },
        maxActivePaths: 4,
        numTrailingBlanks: 1,
        keywordsScore: candidateSettings.defaultBoost,
        keywordsThreshold: candidateSettings.defaultThreshold,
        keywordsFile: stagingPath,
      });
      const candidateStream = candidateSpotter.createStream();

      // Atomic promotion: ONLY swap once candidate spotter & stream are verified live!
      fs.renameSync(stagingPath, activePath);
      this.modelFiles = files;
      this.lexicon = lex;
      this.spotter = candidateSpotter;
      this.stream = candidateStream;
      this.activeKeywords = compiledRes.compiled;
      this.settings = { ...candidateSettings, modelDir: files.modelDir };
      this.lastError = undefined;
      this.emit("changed");
      return { ok: true, errors: [], status: this.getStatus() };
    } catch (err) {
      try {
        if (fs.existsSync(stagingPath)) fs.unlinkSync(stagingPath);
      } catch {
        // ignore
      }
      const msg = `KWS 模型热更新失败（已保留原唤醒词）: ${err instanceof Error ? err.message : String(err)}`;
      this.lastError = msg;
      this.emit("changed");
      return { ok: false, errors: [msg], status: this.getStatus() };
    }
  }

  /**
   * Validates candidate keywords without mutating active spotter.
   */
  validateKeywords(
    entries: KwsKeywordEntry[],
    defaultBoost = this.settings.defaultBoost,
    defaultThreshold = this.settings.defaultThreshold,
  ): KeywordCompileResult {
    const lex = this.getLexicon();
    if (!lex) {
      return { ok: false, compiled: [], errors: [`未找到 ${PINNED_KWS_MODEL_NAME} 模型词典`] };
    }
    return lex.compileAll(entries, defaultBoost, defaultThreshold);
  }

  resetStream(): void {
    if (this.worker && this.workerLoaded) {
      this.worker.postMessage({ type: "reset" });
    }
    if (this.spotter && this.stream) {
      try {
        this.spotter.reset(this.stream);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Feeds a 16 kHz mono PCM S16LE buffer into the active sherpa-onnx KeywordSpotter.
   * When worker mode is active, decodes off the main thread and emits `"detected"` asynchronously;
   * when sync mode is active (unit tests / offline eval), returns detection immediately.
   */
  feedPcm16k(pcm16k: Buffer | Uint8Array, bypassCooldown = false): KwsDetectionEvent | null {
    if (this.worker && this.workerLoaded && (!this.spotter || !bypassCooldown)) {
      if (pcm16k.byteLength < 2) return null;
      const copy = new Uint8Array(pcm16k.byteLength);
      copy.set(pcm16k);
      this.worker.postMessage(
        { type: "feed", pcm: copy.buffer, sampleRate: BOARD_AUDIO_SAMPLE_RATE },
        [copy.buffer],
      );
      return null;
    }
    if (!this.spotter || !this.stream) return null;
    const sampleCount = pcm16k.byteLength >> 1;
    if (sampleCount <= 0) return null;

    const floatSamples = new Float32Array(sampleCount);
    const view = new DataView(pcm16k.buffer, pcm16k.byteOffset, sampleCount * 2);
    for (let i = 0; i < sampleCount; i++) {
      floatSamples[i] = view.getInt16(i * 2, true) / 32768.0;
    }
    return this.feedFloat32(floatSamples, BOARD_AUDIO_SAMPLE_RATE, bypassCooldown);
  }

  feedFloat32(
    samples: Float32Array,
    sampleRate = BOARD_AUDIO_SAMPLE_RATE,
    bypassCooldown = false,
  ): KwsDetectionEvent | null {
    if (!this.spotter || !this.stream || samples.length === 0) return null;

    const cpuBefore = process.cpuUsage();
    this.stream.acceptWaveform({ samples, sampleRate });

    let detected: KwsDetectionEvent | null = null;
    while (this.spotter.isReady(this.stream)) {
      this.spotter.decode(this.stream);
      const res = this.spotter.getResult(this.stream);
      const kw = (res.keyword ?? "").trim();
      if (kw) {
        this.spotter.reset(this.stream);
        const now = Date.now();
        if (bypassCooldown || now - this.lastTriggerAtMs >= Math.max(0, this.settings.cooldownMs)) {
          this.lastTriggerAtMs = now;
          this.detections += 1;
          this.lastDetectedKeyword = kw;
          this.lastDetectedAt = now;
          detected = {
            keyword: kw,
            rawKeyword: kw,
            tokens: Array.isArray(res.tokens) ? res.tokens : [],
            timestampMs: now,
          };
        }
      }
    }

    const cpuDelta = process.cpuUsage(cpuBefore);
    const deltaUs = cpuDelta.user + cpuDelta.system;
    this.processedSamples += samples.length;
    this.cpuAccumUs += deltaUs;
    this.cpuWindowAudioSec += samples.length / sampleRate;
    if (this.cpuWindowAudioSec >= 1.0) {
      // Single-core CPU % = (cpu_sec / real_audio_sec) * 100
      this.lastCpuPercent = Number(
        ((this.cpuAccumUs / 1_000_000 / this.cpuWindowAudioSec) * 100).toFixed(2),
      );
      this.cpuAccumUs = 0;
      this.cpuWindowAudioSec = 0;
    }

    if (detected) {
      this.emit("detected", detected);
      this.emit("changed");
    }
    return detected;
  }

  /**
   * Feeds a complete WAV PCM sample sequence + 0.5 s silence tail (useful for offline eval/tests).
   */
  evaluateWaveSamples(
    samples: Float32Array,
    sampleRate = BOARD_AUDIO_SAMPLE_RATE,
    chunkSamples = 320,
  ): { detections: KwsDetectionEvent[]; cpuUs: number; audioSec: number } {
    this.resetStream();
    const out: KwsDetectionEvent[] = [];
    const cpuBefore = process.cpuUsage();

    for (let off = 0; off < samples.length; off += chunkSamples) {
      const slice = samples.subarray(off, Math.min(samples.length, off + chunkSamples));
      const hit = this.feedFloat32(slice, sampleRate, true);
      if (hit) out.push(hit);
    }
    // Tail padding so final frames flush out of Zipformer lookahead
    const tail = new Float32Array(Math.round(sampleRate * 0.6));
    const tailHit = this.feedFloat32(tail, sampleRate, true);
    if (tailHit) out.push(tailHit);

    const cpuDelta = process.cpuUsage(cpuBefore);
    this.resetStream();
    return {
      detections: out,
      cpuUs: cpuDelta.user + cpuDelta.system,
      audioSec: samples.length / sampleRate,
    };
  }

  getStatus(): KwsStatusSnapshot {
    return {
      enabled: this.settings.enabled,
      modelLoaded: this.isLoaded(),
      modelDir: this.settings.modelDir,
      modelName: PINNED_KWS_MODEL_NAME,
      activeKeywords: this.activeKeywords.map((c) => ({
        phrase: c.phrase,
        label: c.label,
        tokens: c.tokens.join(" "),
        boost: c.boost,
        threshold: c.threshold,
      })),
      detections: this.detections,
      lastDetectedKeyword: this.lastDetectedKeyword,
      lastDetectedAt: this.lastDetectedAt,
      audioProcessedSec: Number((this.processedSamples / BOARD_AUDIO_SAMPLE_RATE).toFixed(1)),
      cpuPercent: this.lastCpuPercent,
      lastError: this.lastError,
    };
  }
}

/**
 * Minimal RIFF PCM16 WAV reader (for sherpa-onnx test_wavs and automated KWS evaluation).
 */
export function readMonoWavPcm16(wavPath: string): { samples: Float32Array; sampleRate: number } {
  const buf = fs.readFileSync(wavPath);
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error(`Invalid WAV file: ${wavPath}`);
  }
  let pos = 12;
  let sampleRate = 16000;
  let numChannels = 1;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;

  while (pos + 8 <= buf.length) {
    const id = buf.toString("ascii", pos, pos + 4);
    const sz = buf.readUInt32LE(pos + 4);
    if (id === "fmt " && sz >= 16) {
      numChannels = buf.readUInt16LE(pos + 10);
      sampleRate = buf.readUInt32LE(pos + 12);
      bitsPerSample = buf.readUInt16LE(pos + 22);
    } else if (id === "data") {
      dataStart = pos + 8;
      dataSize = Math.min(sz, buf.length - dataStart);
      break;
    }
    pos += 8 + sz + (sz & 1);
  }
  if (dataStart < 0 || bitsPerSample !== 16) {
    throw new Error(`Unsupported WAV format (bits=${bitsPerSample}): ${wavPath}`);
  }
  const frameBytes = numChannels * 2;
  const frameCount = Math.floor(dataSize / frameBytes);
  const out = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    out[i] = buf.readInt16LE(dataStart + i * frameBytes) / 32768.0;
  }
  return { samples: out, sampleRate };
}
