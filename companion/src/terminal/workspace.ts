import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_WINDOWS_WORKSPACE_DIR = "D:\\RLCD-Workspace";

const STARTER_AGENTS_MD = `# RLCD-Deck Workspace

This directory is the default workspace for the RLCD-Deck desktop companion (\`pwsh\`, interactive \`pi\`, and the voice-connected \`pi\` coding agent).

## Guidelines
- Place temporary notes, scratch scripts, and newly created files here unless the user explicitly names another location on the PC.
- When the user explicitly asks to inspect or open files, folders, or apps elsewhere on the PC, access those requested paths directly (destructive or out-of-workspace write actions remain protected by the RLCD guard extension).
- When replying to voice-triggered tasks, keep final answers concise, factual, and easy to read aloud, and include exact file paths or outcomes.
`;

export interface WorkspaceEnsureResult {
  dir: string;
  created: boolean;
  agentsSeeded: boolean;
  fallbackUsed: boolean;
  error?: string;
}

export function resolveDefaultWorkspaceDir(): string {
  if (process.platform === "win32") {
    try {
      if (fs.existsSync("D:\\")) {
        return DEFAULT_WINDOWS_WORKSPACE_DIR;
      }
    } catch {
      // fall through
    }
  }
  return path.join(os.homedir(), "RLCD-Workspace");
}

export function ensureWorkspaceReady(requestedDir?: string): WorkspaceEnsureResult {
  const trimmed = (requestedDir ?? "").trim();
  const primary = trimmed ? path.resolve(trimmed) : resolveDefaultWorkspaceDir();

  const tryInit = (dir: string): { ok: true; created: boolean; agentsSeeded: boolean } | { ok: false; error: string } => {
    try {
      const existed = fs.existsSync(dir);
      fs.mkdirSync(dir, { recursive: true });
      const st = fs.statSync(dir);
      if (!st.isDirectory()) {
        return { ok: false, error: `目标路径不是文件夹: ${dir}` };
      }
      const agentsPath = path.join(dir, "AGENTS.md");
      let agentsSeeded = false;
      if (!fs.existsSync(agentsPath)) {
        fs.writeFileSync(agentsPath, STARTER_AGENTS_MD, "utf8");
        agentsSeeded = true;
      }
      return { ok: true, created: !existed, agentsSeeded };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const first = tryInit(primary);
  if (first.ok) {
    return {
      dir: primary,
      created: first.created,
      agentsSeeded: first.agentsSeeded,
      fallbackUsed: false,
    };
  }

  const fallback = path.join(os.homedir(), "RLCD-Workspace");
  if (fallback.toLowerCase() !== primary.toLowerCase()) {
    const second = tryInit(fallback);
    if (second.ok) {
      return {
        dir: fallback,
        created: second.created,
        agentsSeeded: second.agentsSeeded,
        fallbackUsed: true,
        error: first.error,
      };
    }
  }

  return {
    dir: os.homedir(),
    created: false,
    agentsSeeded: false,
    fallbackUsed: true,
    error: first.error,
  };
}

export function resolveRealPathForBoundary(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(resolved)
      : fs.realpathSync(resolved);
  } catch {
    // Walk up until an existing ancestor is found, resolve its realpath, and re-append missing tail
    const missingParts: string[] = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return resolved;
      }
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

export function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  const normRoot = resolveRealPathForBoundary(rootDir);
  const normTarget = resolveRealPathForBoundary(targetPath);
  const cmpRoot = process.platform === "win32" ? normRoot.toLowerCase() : normRoot;
  const cmpTarget = process.platform === "win32" ? normTarget.toLowerCase() : normTarget;
  const rel = path.relative(cmpRoot, cmpTarget);
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return !rel.startsWith("..") && rel !== "..";
}

const DANGEROUS_OPEN_EXTENSIONS = new Set([
  ".exe",
  ".com",
  ".bat",
  ".cmd",
  ".ps1",
  ".psm1",
  ".psd1",
  ".vbs",
  ".vbe",
  ".js",
  ".jse",
  ".mjs",
  ".cjs",
  ".wsf",
  ".wsh",
  ".msi",
  ".msp",
  ".scr",
  ".pif",
  ".hta",
  ".cpl",
  ".reg",
  ".lnk",
  ".url",
  ".jar",
  ".py",
  ".pyw",
  ".sh",
  ".bash",
  ".zsh",
  ".dll",
  ".sys",
  ".appref-ms",
  ".scf",
  ".inf",
]);

export function isDangerousOpenExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return DANGEROUS_OPEN_EXTENSIONS.has(ext);
}

const KNOWN_WINDOWS_APPS: ReadonlyMap<string, { exe: string; args?: string[]; label: string }> = new Map([
  ["notepad", { exe: "notepad.exe", label: "记事本" }],
  ["记事本", { exe: "notepad.exe", label: "记事本" }],
  ["calc", { exe: "calc.exe", label: "计算器" }],
  ["calculator", { exe: "calc.exe", label: "计算器" }],
  ["计算器", { exe: "calc.exe", label: "计算器" }],
  ["explorer", { exe: "explorer.exe", label: "文件资源管理器" }],
  ["资源管理器", { exe: "explorer.exe", label: "文件资源管理器" }],
  ["文件管理器", { exe: "explorer.exe", label: "文件资源管理器" }],
  ["mspaint", { exe: "mspaint.exe", label: "画图" }],
  ["画图", { exe: "mspaint.exe", label: "画图" }],
  ["taskmgr", { exe: "taskmgr.exe", label: "任务管理器" }],
  ["任务管理器", { exe: "taskmgr.exe", label: "任务管理器" }],
  ["wt", { exe: "wt.exe", label: "Windows Terminal" }],
  ["terminal", { exe: "wt.exe", label: "Windows Terminal" }],
  ["终端", { exe: "wt.exe", label: "Windows Terminal" }],
  ["code", { exe: "code.cmd", label: "VS Code" }],
  ["vscode", { exe: "code.cmd", label: "VS Code" }],
  ["vs code", { exe: "code.cmd", label: "VS Code" }],
]);

export function resolveUserPathAlias(rawTarget: string, workspaceDir: string): string {
  const trimmed = rawTarget.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return workspaceDir;

  const lower = trimmed.toLowerCase();
  const home = os.homedir();

  if (lower === "工作区" || lower === "我的工作区" || lower === "workspace" || lower === "rlcd-workspace") {
    return workspaceDir;
  }
  if (lower === "桌面" || lower === "desktop") {
    return path.join(home, "Desktop");
  }
  if (lower === "下载" || lower === "下载文件夹" || lower === "downloads") {
    return path.join(home, "Downloads");
  }
  if (lower === "文档" || lower === "我的文档" || lower === "documents") {
    return path.join(home, "Documents");
  }
  if (trimmed === "~") {
    return home;
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(home, trimmed.slice(2));
  }
  if (/^(桌面|desktop)[/\\]/i.test(trimmed)) {
    return path.join(home, "Desktop", trimmed.replace(/^(桌面|desktop)[/\\]/i, ""));
  }
  if (/^(下载|downloads)[/\\]/i.test(trimmed)) {
    return path.join(home, "Downloads", trimmed.replace(/^(下载|downloads)[/\\]/i, ""));
  }
  if (/^(文档|documents)[/\\]/i.test(trimmed)) {
    return path.join(home, "Documents", trimmed.replace(/^(文档|documents)[/\\]/i, ""));
  }
  if (/^(工作区|workspace)[/\\]/i.test(trimmed)) {
    return path.join(workspaceDir, trimmed.replace(/^(工作区|workspace)[/\\]/i, ""));
  }

  if (path.isAbsolute(trimmed)) {
    return path.resolve(trimmed);
  }

  // Relative filename or subpath: search workspace first, then Desktop / Downloads / Documents
  const candidates = [
    path.join(workspaceDir, trimmed),
    path.join(home, "Desktop", trimmed),
    path.join(home, "Downloads", trimmed),
    path.join(home, "Documents", trimmed),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return path.resolve(c);
    } catch {
      // ignore
    }
  }
  return path.resolve(workspaceDir, trimmed);
}

export function openPathInExplorer(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) return false;
  if (process.platform === "win32") {
    execFile("explorer.exe", [resolved], { windowsHide: true }, () => {});
    return true;
  }
  return false;
}

export interface OpenOnPcResult {
  ok: boolean;
  kind: "url" | "file" | "folder" | "app" | "unknown";
  resolved: string;
  label?: string;
  error?: string;
}

export interface OpenTargetOnPcOptions {
  dryRun?: boolean;
  guardMode?: "tiered" | "strict" | "yolo";
}

/**
 * Safely opens a local file, folder, http(s) URL, or well-known desktop app on Windows
 * without passing raw user text through a shell interpreter.
 * Enforces the active guardMode policy (blocking executables and restricting strict mode to workspace).
 */
export async function openTargetOnPc(
  rawTarget: string,
  workspaceDir: string,
  kind: "auto" | "path" | "url" | "app" = "auto",
  options?: OpenTargetOnPcOptions,
): Promise<OpenOnPcResult> {
  const trimmed = rawTarget.trim();
  const guardMode = options?.guardMode ?? "tiered";
  if (!trimmed) {
    return { ok: false, kind: "unknown", resolved: "", error: "目标路径或应用名称为空" };
  }

  // 1. Safe HTTP(S) URL
  if (kind === "url" || (kind === "auto" && /^https?:\/\//i.test(trimmed))) {
    if (guardMode === "strict") {
      return {
        ok: false,
        kind: "url",
        resolved: trimmed,
        error: "严格工作区隔离模式下禁止打开外部网址",
      };
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      return { ok: false, kind: "url", resolved: trimmed, error: "无效的网址格式" };
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return { ok: false, kind: "url", resolved: trimmed, error: `不支持的协议: ${parsedUrl.protocol}` };
    }
    if (!options?.dryRun && process.platform === "win32") {
      execFile("rundll32.exe", ["url.dll,FileProtocolHandler", parsedUrl.toString()], { windowsHide: true }, () => {});
    }
    return { ok: true, kind: "url", resolved: parsedUrl.toString() };
  }

  // 2. Well-known app alias
  const appEntry = KNOWN_WINDOWS_APPS.get(trimmed.toLowerCase());
  if (appEntry && (kind === "app" || kind === "auto")) {
    if (guardMode === "strict") {
      return {
        ok: false,
        kind: "app",
        resolved: appEntry.exe,
        label: appEntry.label,
        error: "严格工作区隔离模式下禁止启动外部桌面程序",
      };
    }
    if (!options?.dryRun && process.platform === "win32") {
      execFile(appEntry.exe, appEntry.args ?? [], { windowsHide: false }, () => {});
    }
    return { ok: true, kind: "app", resolved: appEntry.exe, label: appEntry.label };
  }

  if (kind === "app") {
    return {
      ok: false,
      kind: "app",
      resolved: trimmed,
      error: `未在允许的常用应用白名单中找到: ${trimmed}`,
    };
  }

  // 3. Local file or folder (with alias expansion)
  const resolved = resolveUserPathAlias(trimmed, workspaceDir);
  const realResolved = resolveRealPathForBoundary(resolved);
  if (guardMode === "strict" && !isPathInsideDir(realResolved, workspaceDir)) {
    return {
      ok: false,
      kind: "unknown",
      resolved: realResolved,
      error: `严格工作区隔离模式下禁止打开工作区外目标: ${realResolved}`,
    };
  }
  if (!fs.existsSync(realResolved)) {
    return {
      ok: false,
      kind: "unknown",
      resolved: realResolved,
      error: `未找到目标文件或目录: ${realResolved}`,
    };
  }

  const stat = fs.statSync(realResolved);
  const resolvedKind = stat.isDirectory() ? "folder" : "file";
  if (
    resolvedKind === "file" &&
    guardMode !== "yolo" &&
    (isDangerousOpenExtension(resolved) || isDangerousOpenExtension(realResolved))
  ) {
    return {
      ok: false,
      kind: "file",
      resolved: realResolved,
      error: `安全策略禁止直接打开可执行文件或脚本: ${path.basename(realResolved)}`,
    };
  }
  if (!options?.dryRun && process.platform === "win32") {
    if (resolvedKind === "folder") {
      execFile("explorer.exe", [realResolved], { windowsHide: true }, () => {});
    } else {
      execFile("rundll32.exe", ["url.dll,FileProtocolHandler", realResolved], { windowsHide: true }, () => {});
    }
  }
  return { ok: true, kind: resolvedKind, resolved: realResolved };
}
