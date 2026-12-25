import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type VoiceAgentGuardMode = "tiered" | "strict" | "yolo";

export interface PendingGuardAction {
  id: string;
  actionHash: string;
  toolName: string;
  riskCategory: string;
  summary: string;
  reviewDetail?: string;
  workspaceDir?: string;
  sessionId?: string;
  input?: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
}

export interface GuardApprovalToken {
  id: string;
  actionHash: string;
  workspaceDir?: string;
  sessionId?: string;
  approvedAt: number;
  expiresAt: number;
}

export interface GuardStateFileData {
  activeSessionId?: string;
  pending: Record<string, PendingGuardAction>;
  approvals: Record<string, GuardApprovalToken>;
}

export type ToolCallGuardDecision =
  | { allowed: true }
  | {
      allowed: false;
      hardBlocked: boolean;
      riskCategory: string;
      summary: string;
      reviewDetail: string;
      actionHash: string;
    };

function resolveRealPathForBoundary(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(resolved)
      : fs.realpathSync(resolved);
  } catch {
    const missingParts: string[] = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      missingParts.unshift(path.basename(cur));
      cur = parent;
      try {
        const realBase =
          typeof fs.realpathSync.native === "function"
            ? fs.realpathSync.native(cur)
            : fs.realpathSync(cur);
        return path.join(realBase, ...missingParts);
      } catch {
        // continue walking up
      }
    }
  }
}

function normalizeForCompare(p: string): string {
  const real = resolveRealPathForBoundary(p);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function isInsideDir(targetPath: string, rootDir: string): boolean {
  const normRoot = normalizeForCompare(rootDir);
  const normTarget = normalizeForCompare(targetPath);
  const rel = path.relative(normRoot, normTarget);
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return !rel.startsWith("..") && rel !== "..";
}

function normalizePathArg(rawPath: string, workspaceDir: string): string {
  const trimmed = rawPath.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return resolveRealPathForBoundary(workspaceDir);
  const resolved = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(workspaceDir, trimmed);
  return resolveRealPathForBoundary(resolved);
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) {
      sorted[key] = canonicalizeValue(v);
    }
  }
  return sorted;
}

function cloneSafeInput(input: Record<string, unknown>): Record<string, unknown> {
  try {
    return JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function buildActionReviewDetail(
  toolName: string,
  input: Record<string, unknown>,
  workspaceDir: string,
): string {
  const name = toolName.toLowerCase().trim();
  if (name === "write") {
    const rawPath = String(input["path"] ?? input["file_path"] ?? input["filePath"] ?? "");
    const resolved = normalizePathArg(rawPath, workspaceDir);
    const content = typeof input["content"] === "string" ? input["content"] : "";
    const digest = crypto.createHash("sha256").update(content).digest("hex").slice(0, 12);
    const preview = content.replace(/\s+/g, " ").slice(0, 120);
    return `写入 ${resolved} (${Buffer.byteLength(content, "utf8")}B, sha256:${digest}): ${preview}${content.length > 120 ? "..." : ""}`;
  }
  if (name === "edit") {
    const rawPath = String(input["path"] ?? input["file_path"] ?? input["filePath"] ?? "");
    const resolved = normalizePathArg(rawPath, workspaceDir);
    const oldText = String(input["oldText"] ?? input["old_string"] ?? input["target"] ?? "");
    const newText = String(input["newText"] ?? input["new_string"] ?? input["replacement"] ?? "");
    const digest = crypto.createHash("sha256").update(JSON.stringify(canonicalizeValue(input))).digest("hex").slice(0, 12);
    if (oldText || newText) {
      const oldPreview = oldText.replace(/\s+/g, " ").slice(0, 50);
      const newPreview = newText.replace(/\s+/g, " ").slice(0, 50);
      return `修改 ${resolved} (sha256:${digest}): "${oldPreview}" -> "${newPreview}"`;
    }
    return `修改 ${resolved} (sha256:${digest})`;
  }
  if (name === "bash" || name === "powershell") {
    const cmd = String(input["command"] ?? "").trim();
    return `${name}: ${cmd.length > 180 ? `${cmd.slice(0, 177)}...` : cmd}`;
  }
  const serialized = JSON.stringify(canonicalizeValue(input));
  return `${name}: ${serialized.length > 180 ? `${serialized.slice(0, 177)}...` : serialized}`;
}

export function computeActionHash(
  toolName: string,
  input: Record<string, unknown>,
  workspaceDir: string,
  sessionId = "",
): string {
  const name = toolName.toLowerCase().trim();
  const wsKey = normalizeForCompare(workspaceDir);
  const sessKey = sessionId.trim();
  let canonical = "";
  if (name === "write" || name === "edit") {
    const rawPath = String(input["path"] ?? input["file_path"] ?? input["filePath"] ?? "");
    const resolvedPath = normalizeForCompare(normalizePathArg(rawPath, workspaceDir));
    const normalizedInput: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) {
      if (k === "path" || k === "file_path" || k === "filePath") continue;
      normalizedInput[k] = v;
    }
    canonical = JSON.stringify(
      canonicalizeValue({
        path: resolvedPath,
        args: normalizedInput,
      }),
    );
  } else if (name === "bash" || name === "powershell") {
    const normalizedInput: Record<string, unknown> = {
      ...input,
      command: String(input["command"] ?? "").trim().replace(/\s+/g, " "),
    };
    canonical = JSON.stringify(canonicalizeValue(normalizedInput));
  } else {
    canonical = JSON.stringify(canonicalizeValue(input));
  }
  return crypto
    .createHash("sha256")
    .update(`${name}|ws=${wsKey}|sess=${sessKey}|${canonical}`)
    .digest("hex")
    .slice(0, 24);
}

interface DangerousCommandRule {
  pattern: RegExp;
  category: string;
  label: string;
}

const DANGEROUS_SHELL_RULES: readonly DangerousCommandRule[] = [
  {
    pattern: /(^|[;&|\s])(rm|del|erase|rmdir|rd|remove-item|ri|clear-content|clc)\b/i,
    category: "destructive_delete",
    label: "删除或清空文件/目录",
  },
  {
    pattern: /\b(format-volume|diskpart|cipher\s+\/w|bcdedit|sfc\s+\/scannow|format\s+[a-z]:)\b/i,
    category: "system_disk",
    label: "磁盘格式化或系统底层变更",
  },
  {
    pattern: /\b(shutdown|restart-computer|stop-computer|logoff)\b/i,
    category: "system_power",
    label: "关机、重启或注销电脑",
  },
  {
    pattern: /\b(reg\s+(add|delete|import)|set-itemproperty|remove-itemproperty|new-itemproperty)\b/i,
    category: "system_registry",
    label: "修改 Windows 注册表",
  },
  {
    pattern: /\b(taskkill|stop-process|kill\s+-9)\b/i,
    category: "process_kill",
    label: "强制终止系统或应用进程",
  },
  {
    pattern: /\bgit\s+(push\s+.*(-f|--force)|reset\s+--hard|clean\s+-[a-z]*f)/i,
    category: "git_destructive",
    label: "破坏性 Git 操作（强推/硬重置/清理）",
  },
  {
    pattern: /([\\/]\.ssh[\\/]|auth\.json|credential|cmdkey\b|vaultcmd\b|id_rsa|id_ed25519)/i,
    category: "sensitive_credentials",
    label: "访问或变更敏感密钥与凭证路径",
  },
  {
    pattern: /\b(move-item|mv|rename-item|set-content|out-file|add-content)\b/i,
    category: "shell_file_mutate",
    label: "Shell 写入或移动文件",
  },
];

function commandTargetsOnlyWorkspace(cmd: string, workspaceDir: string): boolean {
  const normWs = path.resolve(workspaceDir).toLowerCase();
  // If the command references any explicit drive letter path outside workspace, treat as external
  const driveMatches = cmd.match(/[a-z]:[\\/][^\s"'`;&|<>]+/gi) ?? [];
  if (driveMatches.length === 0) {
    // Relative path command inside workspace unless traversing up with ".."
    return !/(^|[\\/])\.\.([\\/]|$)/.test(cmd);
  }
  return driveMatches.every((m) => isInsideDir(m, normWs));
}

function extractReadTargetPaths(input: Record<string, unknown>): string[] {
  const keys = ["path", "file_path", "filePath", "dir", "directory", "cwd", "root", "search_path"];
  const paths: string[] = [];
  for (const k of keys) {
    const val = input[k];
    if (typeof val === "string" && val.trim()) {
      paths.push(val.trim());
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.trim()) {
          paths.push(item.trim());
        }
      }
    }
  }
  return paths;
}

/**
 * Pure deterministic policy evaluator for Pi tool calls triggered from MOSS voice.
 */
export function evaluateToolCallGuard(
  toolName: string,
  input: Record<string, unknown>,
  options: { workspaceDir: string; mode: VoiceAgentGuardMode; sessionId?: string },
): ToolCallGuardDecision {
  const mode = options.mode;
  if (mode === "yolo") {
    return { allowed: true };
  }

  const name = toolName.toLowerCase().trim();
  const ws = resolveRealPathForBoundary(options.workspaceDir);
  const sessionId = options.sessionId ?? "";
  const actionHash = computeActionHash(name, input, ws, sessionId);
  const reviewDetail = buildActionReviewDetail(name, input, ws);

  // 1. Read-only built-in inspection tools:
  //    - tiered: allowed anywhere on PC (read-only inspection)
  //    - strict: strictly restricted to resolved real paths inside workspaceDir
  if (name === "read" || name === "grep" || name === "find" || name === "ls") {
    if (mode === "strict") {
      const targetPaths = extractReadTargetPaths(input);
      for (const rawPath of targetPaths) {
        const resolved = normalizePathArg(rawPath, ws);
        if (!isInsideDir(resolved, ws)) {
          return {
            allowed: false,
            hardBlocked: true,
            riskCategory: "strict_external_read",
            summary: `严格工作区隔离模式下禁止读取工作区外路径: ${resolved}`,
            reviewDetail,
            actionHash,
          };
        }
      }
    }
    return { allowed: true };
  }

  // 2. Write / Edit file tools: allowed inside workspace (after realpath), guarded/blocked outside workspace
  if (name === "write" || name === "edit") {
    const rawPath = String(input["path"] ?? input["file_path"] ?? input["filePath"] ?? "");
    const resolved = normalizePathArg(rawPath, ws);
    if (isInsideDir(resolved, ws)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      hardBlocked: mode === "strict",
      riskCategory: "external_file_write",
      summary: `${name === "write" ? "写入" : "修改"}工作区外文件: ${resolved}`,
      reviewDetail,
      actionHash,
    };
  }

  // 3. Shell tools (powershell / bash)
  if (name === "powershell" || name === "bash") {
    const cmd = String(input["command"] ?? "").trim();
    if (mode === "strict") {
      const preview = cmd.length > 88 ? `${cmd.slice(0, 85)}...` : cmd || "(empty)";
      return {
        allowed: false,
        hardBlocked: true,
        riskCategory: "strict_shell_disabled",
        summary: `严格工作区隔离模式下禁用通用 Shell: ${preview}`,
        reviewDetail,
        actionHash,
      };
    }

    if (!cmd) return { allowed: true };

    for (const rule of DANGEROUS_SHELL_RULES) {
      if (!rule.pattern.test(cmd)) continue;

      // In tiered mode, allow non-destructive shell file writes strictly inside workspace
      if (rule.category === "shell_file_mutate" && commandTargetsOnlyWorkspace(cmd, ws)) {
        continue;
      }

      const preview = cmd.length > 88 ? `${cmd.slice(0, 85)}...` : cmd;
      return {
        allowed: false,
        hardBlocked: false,
        riskCategory: rule.category,
        summary: `${rule.label}: ${preview}`,
        reviewDetail,
        actionHash,
      };
    }

    // Shell redirection (`>` / `>>`) targeting an explicit path outside workspace
    if (/(^|[^2])>>?\s*[^\s&|]+/.test(cmd) && !commandTargetsOnlyWorkspace(cmd, ws)) {
      const preview = cmd.length > 88 ? `${cmd.slice(0, 85)}...` : cmd;
      return {
        allowed: false,
        hardBlocked: false,
        riskCategory: "external_shell_redirect",
        summary: `向工作区外路径重定向写入: ${preview}`,
        reviewDetail,
        actionHash,
      };
    }

    return { allowed: true };
  }

  // 4. Unrecognized / custom / MCP tools:
  //    - strict: hard-blocked (default deny!)
  //    - tiered: requires explicit human confirmation instead of silent allow
  return {
    allowed: false,
    hardBlocked: mode === "strict",
    riskCategory: mode === "strict" ? "strict_unknown_tool" : "unrecognized_tool",
    summary:
      mode === "strict"
        ? `严格工作区隔离模式下禁止未登记工具: ${name}`
        : `未登记扩展工具需确认执行: ${name}`,
    reviewDetail,
    actionHash,
  };
}

export function readGuardStateFile(stateFile: string): GuardStateFileData {
  try {
    if (!stateFile || !fs.existsSync(stateFile)) {
      return { pending: {}, approvals: {} };
    }
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Partial<GuardStateFileData>;
    return {
      activeSessionId: typeof parsed.activeSessionId === "string" ? parsed.activeSessionId : undefined,
      pending: parsed.pending && typeof parsed.pending === "object" ? parsed.pending : {},
      approvals: parsed.approvals && typeof parsed.approvals === "object" ? parsed.approvals : {},
    };
  } catch {
    return { pending: {}, approvals: {} };
  }
}

export function writeGuardStateFile(stateFile: string, data: GuardStateFileData): void {
  if (!stateFile) return;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const now = Date.now();
  // Prune expired records
  for (const [k, v] of Object.entries(data.pending)) {
    if (v.expiresAt < now) delete data.pending[k];
  }
  for (const [k, v] of Object.entries(data.approvals)) {
    if (v.expiresAt < now) delete data.approvals[k];
  }
  const tmp = `${stateFile}.tmp-${process.pid}-${now}-${Math.floor(Math.random() * 1e5)}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, stateFile);
}

export function invalidateGuardState(
  stateFile: string,
  opts?: { sessionId?: string; workspaceDir?: string; all?: boolean; nextActiveSessionId?: string | null },
): void {
  if (!stateFile) return;
  const data = readGuardStateFile(stateFile);
  if (opts?.nextActiveSessionId !== undefined) {
    data.activeSessionId = opts.nextActiveSessionId ?? undefined;
  }
  if (opts?.all) {
    data.pending = {};
    data.approvals = {};
    writeGuardStateFile(stateFile, data);
    return;
  }
  const wsCmp = opts?.workspaceDir ? normalizeForCompare(opts.workspaceDir) : null;
  for (const [k, v] of Object.entries(data.pending)) {
    const matchSess = opts?.sessionId !== undefined && (v.sessionId ?? "") === opts.sessionId;
    const matchWs = wsCmp !== null && (!v.workspaceDir || normalizeForCompare(v.workspaceDir) !== wsCmp);
    if (matchSess || matchWs) delete data.pending[k];
  }
  for (const [k, v] of Object.entries(data.approvals)) {
    const matchSess = opts?.sessionId !== undefined && (v.sessionId ?? "") === opts.sessionId;
    const matchWs = wsCmp !== null && (!v.workspaceDir || normalizeForCompare(v.workspaceDir) !== wsCmp);
    if (matchSess || matchWs) delete data.approvals[k];
  }
  writeGuardStateFile(stateFile, data);
}

export function tryConsumeGuardApproval(
  stateFile: string,
  actionHash: string,
  nowMs = Date.now(),
  expected?: { workspaceDir?: string; sessionId?: string },
): boolean {
  if (!stateFile) return false;
  const data = readGuardStateFile(stateFile);
  const tok = data.approvals[actionHash];
  if (!tok || tok.expiresAt < nowMs) {
    return false;
  }
  if (expected?.workspaceDir && tok.workspaceDir) {
    if (normalizeForCompare(tok.workspaceDir) !== normalizeForCompare(expected.workspaceDir)) {
      return false;
    }
  }
  if (expected?.sessionId !== undefined && tok.sessionId !== undefined) {
    if (tok.sessionId !== expected.sessionId) {
      return false;
    }
  }
  // Single-use token: revoke immediately upon consumption!
  delete data.approvals[actionHash];
  if (tok.id && data.pending[tok.id]) {
    delete data.pending[tok.id];
  }
  writeGuardStateFile(stateFile, data);
  return true;
}

export function recordPendingGuardAction(
  stateFile: string,
  entry: Omit<PendingGuardAction, "id" | "createdAt" | "expiresAt">,
  ttlMs = 120_000,
): PendingGuardAction {
  const now = Date.now();
  const id = `act_${crypto.randomBytes(3).toString("hex")}`;
  const full: PendingGuardAction = {
    ...entry,
    input: entry.input ? cloneSafeInput(entry.input) : undefined,
    id,
    createdAt: now,
    expiresAt: now + ttlMs,
  };
  if (stateFile) {
    const data = readGuardStateFile(stateFile);
    data.pending[id] = full;
    writeGuardStateFile(stateFile, data);
  }
  return full;
}

interface PiExtensionToolCallEvent {
  toolName?: string;
  input?: Record<string, unknown>;
}

interface PiExtensionHost {
  on: (
    eventName: string,
    handler: (event: PiExtensionToolCallEvent) => Promise<{ block?: boolean; reason?: string } | void>,
  ) => void;
}

/**
 * Pi Extension entrypoint loaded via `pi --mode rpc -e <path-to-this-file>`.
 * Enforces deterministic code-level guardrails on voice-triggered Pi tool calls.
 */
export default function rlcdVoiceGuardExtension(pi: PiExtensionHost): void {
  const workspaceDir = resolveRealPathForBoundary(process.env["RLCD_WORKSPACE_DIR"] || process.cwd());
  const rawMode = (process.env["RLCD_GUARD_MODE"] || "tiered").toLowerCase();
  const mode: VoiceAgentGuardMode =
    rawMode === "strict" || rawMode === "yolo" ? rawMode : "tiered";
  const stateFile = process.env["RLCD_GUARD_STATE_FILE"] || "";

  pi.on("tool_call", async (event) => {
    const toolName = typeof event?.toolName === "string" ? event.toolName : "";
    const input =
      event?.input && typeof event.input === "object" && !Array.isArray(event.input)
        ? event.input
        : {};
    if (!toolName) return;

    const currentState = stateFile ? readGuardStateFile(stateFile) : { pending: {}, approvals: {} };
    const sessionId = currentState.activeSessionId ?? "";
    const decision = evaluateToolCallGuard(toolName, input, { workspaceDir, mode, sessionId });
    if (decision.allowed) return;

    if (decision.hardBlocked) {
      return {
        block: true,
        reason: `BLOCKED_BY_STRICT_GUARD: ${decision.summary}`,
      };
    }

    // Tiered mode: check for a single-use human-approved exact-parameter token bound to session & workspace
    if (
      stateFile &&
      tryConsumeGuardApproval(stateFile, decision.actionHash, Date.now(), { workspaceDir, sessionId })
    ) {
      return;
    }

    const pending = recordPendingGuardAction(stateFile, {
      actionHash: decision.actionHash,
      toolName,
      riskCategory: decision.riskCategory,
      summary: decision.summary,
      reviewDetail: decision.reviewDetail,
      workspaceDir,
      sessionId,
      input,
    });

    return {
      block: true,
      reason: `NEEDS_VOICE_CONFIRMATION|id=${pending.id}|risk=${pending.riskCategory}|summary=${pending.summary}`,
    };
  });
}
