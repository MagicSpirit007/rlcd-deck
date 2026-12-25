import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { ensureWorkspaceReady, resolveRealPathForBoundary } from "../terminal/workspace.js";
import type { RegisteredExpression } from "./types.js";
import {
  invalidateGuardState,
  readGuardStateFile,
  writeGuardStateFile,
  type PendingGuardAction,
  type VoiceAgentGuardMode,
} from "./pi-guard-extension.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Strict LF-only JSONL record splitter complying with Pi RPC framing docs:
 * NEVER splits on Unicode line/paragraph separators U+2028 / U+2029 (valid inside JSON strings).
 */
export class JsonlLfSplitter {
  private readonly decoder = new StringDecoder("utf8");
  private remainder = "";

  push(chunk: Buffer | string): string[] {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    const combined = this.remainder + text;
    const records: string[] = [];
    let start = 0;
    while (true) {
      const nl = combined.indexOf("\n", start);
      if (nl < 0) break;
      let line = combined.slice(start, nl);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      if (line.length > 0) {
        records.push(line);
      }
      start = nl + 1;
    }
    this.remainder = combined.slice(start);
    return records;
  }

  flush(): string[] {
    const tail = this.decoder.end();
    const combined = this.remainder + tail;
    this.remainder = "";
    const records: string[] = [];
    let start = 0;
    while (true) {
      const nl = combined.indexOf("\n", start);
      if (nl < 0) break;
      let line = combined.slice(start, nl);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      if (line.length > 0) {
        records.push(line);
      }
      start = nl + 1;
    }
    const rem = combined.slice(start).replace(/\r$/, "");
    if (rem.length > 0) {
      records.push(rem);
    }
    return records;
  }
}

export interface PiToolAuditEntry {
  id: string;
  ts: number;
  toolName: string;
  argsSummary: string;
  status: "running" | "ok" | "blocked" | "error";
  durationMs?: number;
  detail?: string;
}

export interface PiTaskRunResult {
  ok: boolean;
  status: "completed" | "needs_confirmation" | "aborted" | "timeout" | "error";
  replyText: string;
  pendingConfirmation?: {
    pendingActionId: string;
    toolName: string;
    riskCategory: string;
    summary: string;
    reviewDetail?: string;
    workspaceDir?: string;
    sessionId?: string;
    expiresAt?: number;
  };
  toolsUsed: string[];
  durationMs: number;
  error?: string;
}

export interface PiAgentBridgeOptions {
  dataDir: string;
  workspaceDir: string;
  guardMode?: VoiceAgentGuardMode;
  defaultTimeoutMs?: number;
  /** Default false (`--no-session` in RAM per DEVELOPMENT_PLAN.md §4.6 data minimization). */
  persistSession?: boolean;
  /** Optional explicitly configured environment variables for Pi (e.g., dedicated Pi model credentials). */
  extraEnv?: Record<string, string>;
  /** Optional custom command override (used by unit tests to inject a deterministic mock RPC process). */
  spawnCommandOverride?: { file: string; args: string[]; env?: Record<string, string> };
}

export interface PiPendingConfirmationItem {
  id: string;
  toolName: string;
  riskCategory: string;
  summary: string;
  reviewDetail: string;
  workspaceDir: string;
  sessionId: string;
  createdAt: number;
  expiresAt: number;
}

export interface PiAgentStatusSnapshot {
  running: boolean;
  busy: boolean;
  pid: number | null;
  workspaceDir: string;
  guardMode: VoiceAgentGuardMode;
  persistSession: boolean;
  sessionDir: string;
  effectiveWorkspaceDir: string | null;
  effectiveGuardMode: VoiceAgentGuardMode | null;
  pendingRestart: boolean;
  pendingConfirmationCount: number;
  pendingConfirmations: PiPendingConfirmationItem[];
  recentAudit: PiToolAuditEntry[];
  lastError?: string;
}

const VOICE_PI_APPEND_PROMPT = [
  "你现在作为 RLCD-Deck 桌面语音助手的 Coding Agent 后端运行，最终回答会由语音助手朗读给用户。",
  "回答规范：",
  "1. 最终回复必须简洁、口语化、直截了当（通常 1~4 句话），准确说明你做了什么、结果是什么、关键文件路径或结论，避免大段代码块或冗长 Markdown。",
  "2. 如果某次工具调用返回 NEEDS_VOICE_CONFIRMATION，请立即停止尝试绕过，简洁说明你想执行的高危动作，等待用户口头确认后再继续。",
  "3. 如用户指定了某个 SKILL.md 路径，请先用 read 工具读取该 SKILL.md 并遵循其工作流。",
].join("\n");

export function resolvePiRpcCommand(options: {
  sessionDir: string;
  persistSession?: boolean;
  guardExtensionPath: string;
}): { file: string; args: string[] } {
  const sessionArgs = options.persistSession
    ? ["--session-dir", options.sessionDir]
    : ["--no-session"];
  const baseArgs = [
    "--mode",
    "rpc",
    ...sessionArgs,
    "-e",
    options.guardExtensionPath,
    "--append-system-prompt",
    VOICE_PI_APPEND_PROMPT,
  ];

  if (process.platform === "win32") {
    const appData = process.env["APPDATA"] ?? path.join(os.homedir(), "AppData", "Roaming");
    const directCliJs = path.join(
      appData,
      "npm",
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "cli.js",
    );
    if (fs.existsSync(directCliJs)) {
      return { file: process.execPath, args: [directCliJs, ...baseArgs] };
    }
    const piCmd = path.join(appData, "npm", "pi.cmd");
    if (fs.existsSync(piCmd)) {
      return { file: "cmd.exe", args: ["/d", "/c", piCmd, ...baseArgs] };
    }
  }

  return { file: "pi", args: baseArgs };
}

const PI_CHILD_ENV_ALLOWLIST = new Set([
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SYSTEMROOT",
  "WINDIR",
  "SYSTEMDRIVE",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "HOME",
  "USERNAME",
  "USERDOMAIN",
  "COMPUTERNAME",
  "TEMP",
  "TMP",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "PSMODULEPATH",
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "LANG",
  "LC_ALL",
  "TZ",
  "TERM",
  "COLORTERM",
]);

const PI_CHILD_FORBIDDEN_ENV_PATTERN =
  /^(MOSS_|MOSI_|DEEPSEEK_|RLCD_DECK_)|KEY|TOKEN|SECRET|PASS|AUTH|CRED|COOKIE/i;

export function buildPiChildEnv(
  workspaceDir: string,
  guardMode: VoiceAgentGuardMode,
  guardStateFile: string,
  extraEnv?: Record<string, string>,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (typeof v !== "string") continue;
    const upper = k.toUpperCase();
    // Always exclude companion/voice/balance credentials and any secret-like ambient variables
    if (PI_CHILD_FORBIDDEN_ENV_PATTERN.test(k)) continue;
    if (PI_CHILD_ENV_ALLOWLIST.has(upper) || /^PI_/i.test(k)) {
      env[k] = v;
    }
  }
  // Explicitly configured Pi credentials/overrides may be passed separately
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof v !== "string") continue;
      if (/^(MOSS_|MOSI_|DEEPSEEK_|RLCD_DECK_)/i.test(k)) continue;
      env[k] = v;
    }
  }
  env["RLCD_WORKSPACE_DIR"] = workspaceDir;
  env["RLCD_GUARD_MODE"] = guardMode;
  env["RLCD_GUARD_STATE_FILE"] = guardStateFile;
  env["PI_OFFLINE"] = env["PI_OFFLINE"] ?? "0";
  return env;
}

function guardStrictnessRank(mode: VoiceAgentGuardMode): number {
  if (mode === "strict") return 2;
  if (mode === "tiered") return 1;
  return 0;
}

function normalizeWsCompare(dir: string): string {
  const real = resolveRealPathForBoundary(dir);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

export function mapPiToolToExpression(toolName: string): RegisteredExpression {
  const name = toolName.toLowerCase();
  if (name === "read" || name === "grep" || name === "find" || name === "ls") {
    return "searching";
  }
  if (name === "edit" || name === "write") {
    return "writing";
  }
  if (name === "powershell" || name === "bash") {
    return "working";
  }
  return "radar";
}

function summarizeToolArgs(toolName: string, args: unknown): string {
  if (!args || typeof args !== "object") return toolName;
  const r = args as Record<string, unknown>;
  const target =
    r["path"] ?? r["file_path"] ?? r["command"] ?? r["pattern"] ?? r["query"] ?? r["url"];
  if (typeof target === "string" && target.trim()) {
    const clean = target.trim().replace(/\s+/g, " ");
    return clean.length > 44 ? `${clean.slice(0, 41)}...` : clean;
  }
  return toolName;
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec["type"] === "text" && typeof rec["text"] === "string") {
      parts.push(rec["text"]);
    }
  }
  return parts.join("");
}

/**
 * Persistent `pi --mode rpc` subprocess bridge for MOSS voice agent delegation.
 */
export class PiAgentBridge extends EventEmitter {
  private readonly dataDir: string;
  private readonly sessionDir: string;
  private readonly guardStateFile: string;
  private readonly guardExtensionPath: string;
  private readonly extraEnv?: Record<string, string>;
  private readonly spawnOverride?: PiAgentBridgeOptions["spawnCommandOverride"];

  private workspaceDir: string;
  private guardMode: VoiceAgentGuardMode;
  private persistSession: boolean;
  private defaultTimeoutMs: number;
  private activeVoiceSessionId: string | null = null;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private procConfig: {
    workspaceDir: string;
    guardMode: VoiceAgentGuardMode;
    persistSession: boolean;
  } | null = null;
  private pendingRestart = false;
  private stoppingPromise: Promise<void> | null = null;
  private splitter = new JsonlLfSplitter();
  private reqCounter = 0;
  private pendingResponses = new Map<
    string,
    { resolve: (rec: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  private activeRun: {
    startedAtMs: number;
    textBuffer: string;
    finalAssistantText: string;
    lastAssistantStopReason: string | null;
    lastAssistantError: string | null;
    willRetry: boolean;
    toolsUsed: string[];
    blockedConfirmation: PendingGuardAction | null;
    configAbortReason: string | null;
    resolve: (res: PiTaskRunResult) => void;
    timer: NodeJS.Timeout;
  } | null = null;

  private auditLog: PiToolAuditEntry[] = [];
  private activeAuditByToolId = new Map<string, PiToolAuditEntry>();
  private lastError?: string;
  private disposed = false;

  constructor(options: PiAgentBridgeOptions) {
    super();
    this.dataDir = options.dataDir;
    this.sessionDir = path.join(this.dataDir, "pi-voice-sessions");
    this.guardStateFile = path.join(this.dataDir, "pi-guard-state.json");
    this.extraEnv = options.extraEnv;
    this.spawnOverride = options.spawnCommandOverride;
    this.workspaceDir = ensureWorkspaceReady(options.workspaceDir).dir;
    this.guardMode = options.guardMode ?? "tiered";
    this.persistSession = options.persistSession === true;
    this.defaultTimeoutMs = Math.max(5000, options.defaultTimeoutMs ?? 90_000);

    // Resolve extension file for both compiled dist/*.js and tsx src/*.ts runs
    const jsPath = path.join(__dirname, "pi-guard-extension.js");
    const tsPath = path.join(__dirname, "pi-guard-extension.ts");
    this.guardExtensionPath = fs.existsSync(jsPath) ? jsPath : tsPath;
  }

  getPendingConfirmations(): PiPendingConfirmationItem[] {
    const guardData = readGuardStateFile(this.guardStateFile);
    const now = Date.now();
    const curWs = normalizeWsCompare(this.workspaceDir);
    const out: PiPendingConfirmationItem[] = [];
    for (const p of Object.values(guardData.pending)) {
      if (p.expiresAt < now) continue;
      if (p.workspaceDir && normalizeWsCompare(p.workspaceDir) !== curWs) continue;
      if (p.sessionId && this.activeVoiceSessionId && p.sessionId !== this.activeVoiceSessionId) continue;
      out.push({
        id: p.id,
        toolName: p.toolName,
        riskCategory: p.riskCategory,
        summary: p.summary,
        reviewDetail: p.reviewDetail ?? p.summary,
        workspaceDir: p.workspaceDir ?? this.workspaceDir,
        sessionId: p.sessionId ?? "",
        createdAt: p.createdAt,
        expiresAt: p.expiresAt,
      });
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  setActiveVoiceSession(sessionId: string | null): void {
    const next = sessionId?.trim() || null;
    const prev = this.activeVoiceSessionId;
    this.activeVoiceSessionId = next;
    if (prev && prev !== next) {
      invalidateGuardState(this.guardStateFile, {
        sessionId: prev,
        nextActiveSessionId: next,
      });
    } else if (next === null) {
      // Hangup / disconnect / mute invalidates all pending voice actions & unused approvals
      invalidateGuardState(this.guardStateFile, {
        all: true,
        nextActiveSessionId: null,
      });
    } else {
      invalidateGuardState(this.guardStateFile, {
        nextActiveSessionId: next,
      });
    }
    this.emit("status_changed", this.getStatus());
  }

  getStatus(): PiAgentStatusSnapshot {
    const pendingList = this.getPendingConfirmations();
    return {
      running: this.proc !== null,
      busy: this.activeRun !== null,
      pid: this.proc?.pid ?? null,
      workspaceDir: this.workspaceDir,
      guardMode: this.guardMode,
      persistSession: this.persistSession,
      sessionDir: this.sessionDir,
      effectiveWorkspaceDir: this.proc ? (this.procConfig?.workspaceDir ?? null) : null,
      effectiveGuardMode: this.proc ? (this.procConfig?.guardMode ?? null) : null,
      pendingRestart: this.pendingRestart,
      pendingConfirmationCount: pendingList.length,
      pendingConfirmations: pendingList,
      recentAudit: this.auditLog.slice(0, 25),
      lastError: this.lastError,
    };
  }

  updateConfig(patch: {
    workspaceDir?: string;
    guardMode?: VoiceAgentGuardMode;
    defaultTimeoutMs?: number;
    persistSession?: boolean;
  }): void {
    let workspaceChanged = false;
    let guardChanged = false;
    let guardTightened = false;
    let persistChanged = false;

    if (patch.workspaceDir) {
      const nextWs = ensureWorkspaceReady(patch.workspaceDir).dir;
      if (normalizeWsCompare(nextWs) !== normalizeWsCompare(this.workspaceDir)) {
        this.workspaceDir = nextWs;
        workspaceChanged = true;
      }
    }
    if (patch.guardMode && patch.guardMode !== this.guardMode) {
      guardTightened = guardStrictnessRank(patch.guardMode) > guardStrictnessRank(this.guardMode);
      this.guardMode = patch.guardMode;
      guardChanged = true;
    }
    if (typeof patch.persistSession === "boolean" && patch.persistSession !== this.persistSession) {
      this.persistSession = patch.persistSession;
      persistChanged = true;
    }
    if (typeof patch.defaultTimeoutMs === "number" && Number.isFinite(patch.defaultTimeoutMs)) {
      this.defaultTimeoutMs = Math.max(5000, Math.min(300_000, Math.round(patch.defaultTimeoutMs)));
    }

    if (workspaceChanged || guardTightened) {
      // Invalidate all pending requests & approvals whenever workspace changes or permissions tighten
      invalidateGuardState(this.guardStateFile, { all: true, nextActiveSessionId: this.activeVoiceSessionId });
    }

    if (workspaceChanged || guardChanged || persistChanged) {
      if (this.proc) {
        this.pendingRestart = true;
        if (!this.activeRun) {
          void this.stopProcess();
        } else if (guardTightened || workspaceChanged) {
          // Immediately abort in-flight task when permissions tighten or workspace changes
          this.activeRun.configAbortReason = guardTightened
            ? "权限已收紧，当前任务已中止；后续任务将在新权限下重启执行。"
            : "工作区已切换，当前任务已中止；后续任务将在新工作区下重启执行。";
          void this.abortCurrentRun().catch(() => {});
        }
      }
    }
    this.emit("status_changed", this.getStatus());
  }

  private isProcessConfigCurrent(): boolean {
    if (!this.proc || !this.procConfig) return false;
    if (this.pendingRestart) return false;
    return (
      normalizeWsCompare(this.procConfig.workspaceDir) === normalizeWsCompare(this.workspaceDir) &&
      this.procConfig.guardMode === this.guardMode &&
      this.procConfig.persistSession === this.persistSession
    );
  }

  private async ensureProcessReadyForConfig(): Promise<ChildProcessWithoutNullStreams> {
    if (this.stoppingPromise) {
      await this.stoppingPromise;
    }
    if (this.proc && !this.isProcessConfigCurrent()) {
      await this.stopProcess();
    }
    return this.ensureProcessStarted();
  }

  private pushAudit(entry: PiToolAuditEntry): void {
    this.auditLog.unshift(entry);
    if (this.auditLog.length > 60) {
      this.auditLog.length = 60;
    }
    this.emit("audit_updated", this.auditLog.slice(0, 25));
  }

  private ensureProcessStarted(): ChildProcessWithoutNullStreams {
    if (this.disposed) {
      throw new Error("PiAgentBridge 已关闭");
    }
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }

    const ws = ensureWorkspaceReady(this.workspaceDir);
    this.workspaceDir = ws.dir;
    if (this.persistSession) {
      fs.mkdirSync(this.sessionDir, { recursive: true });
    }

    const cmd = this.spawnOverride
      ? { file: this.spawnOverride.file, args: this.spawnOverride.args }
      : resolvePiRpcCommand({
          sessionDir: this.sessionDir,
          persistSession: this.persistSession,
          guardExtensionPath: this.guardExtensionPath,
        });

    const env = {
      ...buildPiChildEnv(this.workspaceDir, this.guardMode, this.guardStateFile, this.extraEnv),
      ...(this.spawnOverride?.env ?? {}),
    };

    const child = spawn(cmd.file, cmd.args, {
      cwd: this.workspaceDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.proc = child;
    this.procConfig = {
      workspaceDir: this.workspaceDir,
      guardMode: this.guardMode,
      persistSession: this.persistSession,
    };
    this.pendingRestart = false;
    this.splitter = new JsonlLfSplitter();
    this.lastError = undefined;

    child.stdout.on("data", (chunk: Buffer) => {
      if (this.proc !== child) return;
      const lines = this.splitter.push(chunk);
      for (const line of lines) {
        this.handleStdoutLine(line);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (this.proc !== child) return;
      const text = chunk.toString("utf8").trim();
      if (text) {
        this.emit("stderr", text);
      }
    });

    child.on("error", (err) => {
      if (this.proc !== child) return;
      this.lastError = err.message;
      this.failActiveWaiters(new Error(`Pi RPC 进程错误: ${err.message}`));
      this.proc = null;
      this.procConfig = null;
      this.emit("status_changed", this.getStatus());
    });

    child.on("exit", (code, signal) => {
      if (this.proc !== child) return;
      for (const line of this.splitter.flush()) {
        this.handleStdoutLine(line);
      }
      this.proc = null;
      this.procConfig = null;
      if (code !== 0 && code !== null) {
        this.lastError = `Pi RPC 退出 (code=${code}${signal ? ` signal=${signal}` : ""})`;
      }
      this.failActiveWaiters(
        new Error(`Pi RPC 进程提前退出 (code=${code ?? "null"})`),
      );
      this.emit("status_changed", this.getStatus());
    });

    this.emit("status_changed", this.getStatus());
    return child;
  }

  private clearActiveRun(): void {
    const run = this.activeRun;
    if (!run) return;
    this.activeRun = null;
    clearTimeout(run.timer);
  }

  private failActiveWaiters(err: Error): void {
    for (const [id, p] of this.pendingResponses.entries()) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pendingResponses.delete(id);
    }
    if (this.activeRun) {
      const run = this.activeRun;
      this.activeRun = null;
      clearTimeout(run.timer);
      run.resolve({
        ok: false,
        status: "error",
        replyText: "",
        toolsUsed: run.toolsUsed,
        durationMs: Date.now() - run.startedAtMs,
        error: err.message,
      });
    }
  }

  private sendRpcCommand(
    cmd: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    const child = this.ensureProcessStarted();
    const id = `rlcd-${++this.reqCounter}-${crypto.randomBytes(2).toString("hex")}`;
    const payload = JSON.stringify({ id, ...cmd }) + "\n";

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingResponses.delete(id);
        reject(new Error(`Pi RPC 命令超时 (${String(cmd["type"] ?? "")})`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingResponses.set(id, { resolve, reject, timer });
      child.stdin.write(payload, "utf8", (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingResponses.delete(id);
          reject(err);
        }
      });
    });
  }

  private handleStdoutLine(line: string): void {
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = typeof rec["type"] === "string" ? rec["type"] : "";

    // 1. Command response correlation
    if (type === "response") {
      const id = typeof rec["id"] === "string" ? rec["id"] : "";
      if (id && this.pendingResponses.has(id)) {
        const waiter = this.pendingResponses.get(id)!;
        clearTimeout(waiter.timer);
        this.pendingResponses.delete(id);
        waiter.resolve(rec);
      }
      return;
    }

    // 2. Streaming assistant deltas & turn/message error state
    if (type === "message_start" && this.activeRun) {
      const msg = rec["message"] as Record<string, unknown> | undefined;
      if (msg?.["role"] === "assistant") {
        this.activeRun.textBuffer = "";
      }
      return;
    }

    if (type === "message_update" && this.activeRun) {
      const ev = rec["assistantMessageEvent"] as Record<string, unknown> | undefined;
      if (ev?.["type"] === "text_delta" && typeof ev["delta"] === "string") {
        this.activeRun.textBuffer += ev["delta"];
        this.emit("text_delta", { delta: ev["delta"] });
      } else if (ev?.["type"] === "text_end" && typeof ev["content"] === "string") {
        this.activeRun.finalAssistantText = ev["content"];
      }
      return;
    }

    if (type === "message_end" && this.activeRun) {
      const msg = rec["message"] as Record<string, unknown> | undefined;
      if (msg?.["role"] === "assistant") {
        const stopReason = typeof msg["stopReason"] === "string" ? msg["stopReason"].trim() : null;
        const errMsg =
          typeof msg["errorMessage"] === "string" && msg["errorMessage"].trim()
            ? msg["errorMessage"].trim()
            : typeof msg["error"] === "string" && msg["error"].trim()
              ? msg["error"].trim()
              : null;
        this.activeRun.lastAssistantStopReason = stopReason;
        if (stopReason === "error" || stopReason === "aborted") {
          this.activeRun.lastAssistantError = errMsg || (stopReason === "error" ? "Pi 模型返回错误" : null);
          // Prevent earlier intermediate progress text from masquerading as a successful final answer
          this.activeRun.finalAssistantText = "";
          this.activeRun.textBuffer = "";
        } else {
          this.activeRun.lastAssistantError = null;
          const txt = extractTextFromMessageContent(msg["content"]).trim();
          if (txt) {
            this.activeRun.finalAssistantText = txt;
          }
        }
      }
      return;
    }

    if (type === "agent_end" && this.activeRun) {
      this.activeRun.willRetry = rec["willRetry"] === true;
      const messages = rec["messages"];
      if (Array.isArray(messages)) {
        for (let i = messages.length - 1; i >= 0; i--) {
          const msg = messages[i] as Record<string, unknown> | undefined;
          if (msg?.["role"] === "assistant") {
            const stopReason = typeof msg["stopReason"] === "string" ? msg["stopReason"].trim() : null;
            const errMsg =
              typeof msg["errorMessage"] === "string" && msg["errorMessage"].trim()
                ? msg["errorMessage"].trim()
                : typeof msg["error"] === "string" && msg["error"].trim()
                  ? msg["error"].trim()
                  : null;
            if (stopReason) this.activeRun.lastAssistantStopReason = stopReason;
            if (stopReason === "error") {
              this.activeRun.lastAssistantError = errMsg || this.activeRun.lastAssistantError || "Pi 模型返回错误";
              this.activeRun.finalAssistantText = "";
              this.activeRun.textBuffer = "";
            } else if (stopReason && stopReason !== "aborted") {
              this.activeRun.lastAssistantError = null;
            }
            break;
          }
        }
      }
      return;
    }

    // 3. Tool execution lifecycle -> live RLCD expressions + subtitles + audit log
    if (type === "tool_execution_start") {
      const toolCallId = String(rec["toolCallId"] ?? `tc-${Date.now()}`);
      const toolName = String(rec["toolName"] ?? "tool");
      const argsSummary = summarizeToolArgs(toolName, rec["args"]);
      if (this.activeRun) {
        this.activeRun.toolsUsed.push(toolName);
      }
      const entry: PiToolAuditEntry = {
        id: toolCallId,
        ts: Date.now(),
        toolName,
        argsSummary,
        status: "running",
      };
      this.activeAuditByToolId.set(toolCallId, entry);
      this.pushAudit(entry);
      this.emit("tool_start", {
        toolCallId,
        toolName,
        summary: argsSummary,
        expression: mapPiToolToExpression(toolName),
      });
      return;
    }

    if (type === "tool_execution_end") {
      const toolCallId = String(rec["toolCallId"] ?? "");
      const toolName = String(rec["toolName"] ?? "tool");
      const isError = rec["isError"] === true;
      const durationMs = typeof rec["durationMs"] === "number" ? Math.round(rec["durationMs"]) : undefined;
      const resultObj = rec["result"] as Record<string, unknown> | undefined;
      const resultText = extractTextFromMessageContent(resultObj?.["content"]);

      const guardMatch = /NEEDS_VOICE_CONFIRMATION\|id=([^|\s]+)\|risk=([^|\s]+)\|summary=([^\r\n]+)/.exec(
        resultText,
      );
      const isBlocked = Boolean(guardMatch) || resultText.includes("BLOCKED_BY_STRICT_GUARD");

      if (guardMatch && this.activeRun) {
        const pendingId = guardMatch[1]!;
        const guardData = readGuardStateFile(this.guardStateFile);
        this.activeRun.blockedConfirmation = guardData.pending[pendingId] ?? {
          id: pendingId,
          actionHash: "",
          toolName,
          riskCategory: guardMatch[2]!,
          summary: guardMatch[3]!,
          createdAt: Date.now(),
          expiresAt: Date.now() + 120_000,
        };
      }

      const existing = this.activeAuditByToolId.get(toolCallId);
      if (existing) {
        existing.status = isBlocked ? "blocked" : isError ? "error" : "ok";
        existing.durationMs = durationMs;
        if (guardMatch) existing.detail = `待确认: ${guardMatch[3]}`;
        else if (isBlocked) existing.detail = resultText.slice(0, 120);
        else if (isError) existing.detail = resultText.slice(0, 120);
        this.activeAuditByToolId.delete(toolCallId);
        this.emit("audit_updated", this.auditLog.slice(0, 25));
      }

      this.emit("tool_end", {
        toolCallId,
        toolName,
        isError,
        blocked: isBlocked,
        durationMs,
        summary: existing?.argsSummary ?? toolName,
      });
      return;
    }

    // 4. Extension UI dialog fallback (prevent hangs if any third-party extension asks for confirm/select)
    if (type === "extension_ui_request") {
      const reqId = typeof rec["id"] === "string" ? rec["id"] : "";
      const method = typeof rec["method"] === "string" ? rec["method"] : "";
      if (reqId && (method === "confirm" || method === "select" || method === "input" || method === "editor")) {
        this.proc?.stdin.write(
          JSON.stringify({ type: "extension_ui_response", id: reqId, cancelled: true }) + "\n",
          "utf8",
        );
      }
      return;
    }

    // 5. Run settled
    if (type === "agent_settled" && this.activeRun) {
      const run = this.activeRun;
      this.activeRun = null;
      clearTimeout(run.timer);

      const aborted = rec["aborted"] === true;
      const replyText = (run.finalAssistantText || run.textBuffer).trim();
      const durationMs = Date.now() - run.startedAtMs;

      if (run.blockedConfirmation) {
        run.resolve({
          ok: true,
          status: "needs_confirmation",
          replyText:
            replyText ||
            `该操作属于高风险动作（${run.blockedConfirmation.summary}），请在本地配置台核对并确认后才能继续。`,
          pendingConfirmation: {
            pendingActionId: run.blockedConfirmation.id,
            toolName: run.blockedConfirmation.toolName,
            riskCategory: run.blockedConfirmation.riskCategory,
            summary: run.blockedConfirmation.summary,
            reviewDetail: run.blockedConfirmation.reviewDetail,
            workspaceDir: run.blockedConfirmation.workspaceDir,
            sessionId: run.blockedConfirmation.sessionId,
            expiresAt: run.blockedConfirmation.expiresAt,
          },
          toolsUsed: run.toolsUsed,
          durationMs,
        });
      } else if (aborted || run.configAbortReason || run.lastAssistantStopReason === "aborted") {
        run.resolve({
          ok: false,
          status: "aborted",
          replyText: run.configAbortReason || replyText || "任务已中止。",
          toolsUsed: run.toolsUsed,
          durationMs,
          error: run.configAbortReason ?? undefined,
        });
      } else if (run.lastAssistantStopReason === "error" || (run.lastAssistantError && !run.willRetry)) {
        const errText = run.lastAssistantError || "Pi 模型执行失败";
        this.lastError = errText;
        run.resolve({
          ok: false,
          status: "error",
          replyText: "",
          toolsUsed: run.toolsUsed,
          durationMs,
          error: errText,
        });
      } else {
        run.resolve({
          ok: true,
          status: "completed",
          replyText: replyText || "任务已完成。",
          toolsUsed: run.toolsUsed,
          durationMs,
        });
      }
      if (this.pendingRestart && this.proc) {
        void this.stopProcess();
      }
      this.emit("status_changed", this.getStatus());
    }
  }

  async runTask(opts: {
    task: string;
    skillPath?: string;
    resetSession?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<PiTaskRunResult> {
    const taskText = opts.task.trim();
    if (!taskText) {
      return {
        ok: false,
        status: "error",
        replyText: "",
        toolsUsed: [],
        durationMs: 0,
        error: "任务描述为空",
      };
    }

    if (opts.signal?.aborted) {
      return {
        ok: false,
        status: "aborted",
        replyText: "任务已在启动前取消。",
        toolsUsed: [],
        durationMs: 0,
      };
    }

    if (this.activeRun) {
      return {
        ok: false,
        status: "error",
        replyText: "",
        toolsUsed: [],
        durationMs: 0,
        error: "Pi 当前正在执行上一项任务，请等待完成或先取消",
      };
    }

    const startedAtMs = Date.now();
    const timeoutMs = Math.max(5000, opts.timeoutMs ?? this.defaultTimeoutMs);
    const onSignalAbort = () => {
      void this.abortCurrentRun().catch(() => {});
    };
    opts.signal?.addEventListener("abort", onSignalAbort, { once: true });

    try {
      await this.ensureProcessReadyForConfig();
      if (opts.signal?.aborted) {
        return {
          ok: false,
          status: "aborted",
          replyText: "任务已取消。",
          toolsUsed: [],
          durationMs: Date.now() - startedAtMs,
        };
      }
      if (opts.resetSession) {
        await this.sendRpcCommand({ type: "new_session" }, 8000);
        if (opts.signal?.aborted) {
          return {
            ok: false,
            status: "aborted",
            replyText: "任务已取消。",
            toolsUsed: [],
            durationMs: Date.now() - startedAtMs,
          };
        }
      }

      let message = taskText;
      if (opts.skillPath && fs.existsSync(opts.skillPath)) {
        message = `请先使用 read 工具读取并遵循技能文档 ${opts.skillPath} 的指令，然后完成用户需求：\n${taskText}`;
      }

      const settledPromise = new Promise<PiTaskRunResult>((resolve) => {
        const timer = setTimeout(() => {
          if (this.activeRun?.resolve === resolve) {
            const run = this.activeRun;
            this.activeRun = null;
            void this.abortCurrentRun().catch(() => {});
            resolve({
              ok: false,
              status: "timeout",
              replyText: (run.finalAssistantText || run.textBuffer).trim(),
              toolsUsed: run.toolsUsed,
              durationMs: Date.now() - startedAtMs,
              error: `Pi 任务执行超时 (${Math.round(timeoutMs / 1000)}s)`,
            });
            if (this.pendingRestart && this.proc) {
              void this.stopProcess();
            }
            this.emit("status_changed", this.getStatus());
          }
        }, timeoutMs);
        timer.unref?.();

        this.activeRun = {
          startedAtMs,
          textBuffer: "",
          finalAssistantText: "",
          lastAssistantStopReason: null,
          lastAssistantError: null,
          willRetry: false,
          toolsUsed: [],
          blockedConfirmation: null,
          configAbortReason: null,
          resolve,
          timer,
        };
      });

      this.emit("status_changed", this.getStatus());

      const resp = await this.sendRpcCommand({ type: "prompt", message }, 15_000);
      if (resp["success"] !== true) {
        this.clearActiveRun();
        this.emit("status_changed", this.getStatus());
        return {
          ok: false,
          status: "error",
          replyText: "",
          toolsUsed: [],
          durationMs: Date.now() - startedAtMs,
          error: String(resp["error"] ?? "Pi 拒绝接受任务"),
        };
      }

      const data = resp["data"] as Record<string, unknown> | undefined;
      if (data?.["disposition"] === "handled") {
        this.clearActiveRun();
        this.emit("status_changed", this.getStatus());
        return {
          ok: true,
          status: "completed",
          replyText: "命令已由扩展处理完成。",
          toolsUsed: [],
          durationMs: Date.now() - startedAtMs,
        };
      }

      return await settledPromise;
    } catch (err) {
      this.clearActiveRun();
      this.emit("status_changed", this.getStatus());
      return {
        ok: false,
        status: "error",
        replyText: "",
        toolsUsed: [],
        durationMs: Date.now() - startedAtMs,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      opts.signal?.removeEventListener("abort", onSignalAbort);
    }
  }

  /**
   * Resolves a guard-blocked risky action ONLY when triggered by a trusted human confirmation path
   * (authenticated local Web console or independent hardware action).
   * Mints a single-use 60s exact-parameter approval token bound to actionHash + workspace + session,
   * pre-checks launch readiness before minting, and revokes the token if launch fails.
   */
  async confirmPendingAction(
    pendingActionId: string,
    approve: boolean,
    timeoutOrOpts?:
      | number
      | {
          timeoutMs?: number;
          expectedSessionId?: string | null;
          expectedWorkspaceDir?: string;
          signal?: AbortSignal;
        },
  ): Promise<PiTaskRunResult> {
    const startedAtMs = Date.now();
    const opts =
      typeof timeoutOrOpts === "number"
        ? { timeoutMs: timeoutOrOpts }
        : (timeoutOrOpts ?? {});
    const id = pendingActionId.trim();
    const data = readGuardStateFile(this.guardStateFile);
    const pending = data.pending[id];

    if (!pending || pending.expiresAt < Date.now()) {
      return {
        ok: false,
        status: "error",
        replyText: "",
        toolsUsed: [],
        durationMs: 0,
        error: `未找到有效的待确认操作 (${id})，可能已过期或已失效`,
      };
    }

    const expectedWs = opts.expectedWorkspaceDir ?? this.workspaceDir;
    if (pending.workspaceDir && normalizeWsCompare(pending.workspaceDir) !== normalizeWsCompare(expectedWs)) {
      delete data.pending[id];
      writeGuardStateFile(this.guardStateFile, data);
      this.emit("status_changed", this.getStatus());
      return {
        ok: false,
        status: "error",
        replyText: "",
        toolsUsed: [],
        durationMs: 0,
        error: "工作区已变更，旧确认请求已自动失效",
      };
    }

    const expectedSess =
      opts.expectedSessionId !== undefined ? opts.expectedSessionId : this.activeVoiceSessionId;
    if (pending.sessionId && expectedSess !== null && pending.sessionId !== expectedSess) {
      delete data.pending[id];
      writeGuardStateFile(this.guardStateFile, data);
      this.emit("status_changed", this.getStatus());
      return {
        ok: false,
        status: "error",
        replyText: "",
        toolsUsed: [],
        durationMs: 0,
        error: "当前语音会话已变更，旧确认请求已自动失效",
      };
    }

    if (!approve) {
      delete data.pending[id];
      if (data.approvals[pending.actionHash]) {
        delete data.approvals[pending.actionHash];
      }
      writeGuardStateFile(this.guardStateFile, data);
      this.pushAudit({
        id: `deny-${id}`,
        ts: Date.now(),
        toolName: pending.toolName,
        argsSummary: pending.summary,
        status: "blocked",
        detail: "用户已拒绝执行",
      });
      this.emit("status_changed", this.getStatus());
      return {
        ok: true,
        status: "aborted",
        replyText: `已取消操作：${pending.summary}`,
        toolsUsed: [],
        durationMs: Date.now() - startedAtMs,
      };
    }

    // Pre-check launchability BEFORE minting any approval token!
    if (this.disposed) {
      return {
        ok: false,
        status: "error",
        replyText: "",
        toolsUsed: [],
        durationMs: 0,
        error: "PiAgentBridge 已关闭，无法批准执行",
      };
    }
    if (this.activeRun) {
      return {
        ok: false,
        status: "error",
        replyText: "",
        toolsUsed: [],
        durationMs: 0,
        error: "Pi 当前正在执行另一项任务，未发放放行令牌，请稍后重试",
      };
    }
    if (opts.signal?.aborted) {
      return {
        ok: false,
        status: "aborted",
        replyText: "确认操作已被取消。",
        toolsUsed: [],
        durationMs: 0,
      };
    }

    // Mint single-use 60s approval token bound strictly to full-parameter actionHash + workspace + session
    const now = Date.now();
    data.approvals[pending.actionHash] = {
      id: pending.id,
      actionHash: pending.actionHash,
      workspaceDir: pending.workspaceDir ?? this.workspaceDir,
      sessionId: pending.sessionId ?? (this.activeVoiceSessionId ?? ""),
      approvedAt: now,
      expiresAt: now + 60_000,
    };
    writeGuardStateFile(this.guardStateFile, data);
    this.emit("status_changed", this.getStatus());

    const reviewHint = pending.reviewDetail ? `\n已批准参数摘要：${pending.reviewDetail}` : "";
    const result = await this.runTask({
      task: `用户已确认刚才被保护扩展拦截的操作（${pending.summary}），一次性放行令牌已生效。请严格使用与拦截前完全一致的参数直接重新执行该确切操作并简洁汇报结果（任何参数或正文变更都将被再次拦截）。${reviewHint}`,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });

    // Always revoke any unconsumed approval token after the confirmation run finishes or fails
    try {
      const after = readGuardStateFile(this.guardStateFile);
      let changed = false;
      if (after.approvals[pending.actionHash]) {
        delete after.approvals[pending.actionHash];
        changed = true;
      }
      if (result.ok && after.pending[id]) {
        delete after.pending[id];
        changed = true;
      }
      if (changed) {
        writeGuardStateFile(this.guardStateFile, after);
        this.emit("status_changed", this.getStatus());
      }
    } catch {
      // ignore cleanup error
    }

    return result;
  }

  async abortCurrentRun(): Promise<boolean> {
    if (!this.proc) return false;
    try {
      await this.sendRpcCommand({ type: "clear_queue" }, 3000).catch(() => {});
      await this.sendRpcCommand({ type: "abort" }, 5000).catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  async resetSession(clearPersistedFiles = false): Promise<boolean> {
    const data = readGuardStateFile(this.guardStateFile);
    data.pending = {};
    data.approvals = {};
    writeGuardStateFile(this.guardStateFile, data);
    if (clearPersistedFiles && fs.existsSync(this.sessionDir)) {
      try {
        fs.rmSync(this.sessionDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
    if (!this.proc) {
      this.emit("status_changed", this.getStatus());
      return true;
    }
    try {
      await this.sendRpcCommand({ type: "new_session" }, 8000);
      this.emit("status_changed", this.getStatus());
      return true;
    } catch {
      return false;
    }
  }

  async stopProcess(): Promise<void> {
    if (this.stoppingPromise) {
      return this.stoppingPromise;
    }
    const child = this.proc;
    this.proc = null;
    this.procConfig = null;
    if (!child) return;

    const p = (async () => {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      await Promise.race([
        new Promise<void>((resolve) => child.once("exit", () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ]);
      try {
        if (child.exitCode === null) child.kill();
      } catch {
        // ignore
      }
      this.emit("status_changed", this.getStatus());
    })().finally(() => {
      if (this.stoppingPromise === p) {
        this.stoppingPromise = null;
      }
    });
    this.stoppingPromise = p;
    return p;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.failActiveWaiters(new Error("PiAgentBridge shutting down"));
    await this.stopProcess();
  }
}
