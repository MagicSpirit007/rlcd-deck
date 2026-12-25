import { resolveDefaultWorkspaceDir } from "./workspace.js";
import type { TerminalSelectionRange } from "./vt-input.js";

export type TerminalProfileId = "pwsh" | "pi";
export type TerminalFontSize = "small" | "medium" | "large";
export type ScreenControlEdge = "bottom" | "right" | "left";

export interface ScreenControlSettings {
  enabled: boolean;
  /** Global Win32 hotkey to toggle RLCD takeover mode (default "Ctrl+Alt+Space"). */
  hotkey: string;
  /** Allow crossing a configured monitor edge with mouse pointer to enter RLCD takeover mode (only while on the terminal page). */
  edgeCrossingEnabled: boolean;
  /** Physical placement of RLCD relative to main monitor. */
  edge: ScreenControlEdge;
  /** Dwell duration in ms at the edge before entering takeover (prevents accidental triggers). */
  edgeDwellMs: number;
  /** Active edge span percentage [0..100] along orthogonal axis (avoids corners/taskbar/close X). */
  edgeSpanStartPct: number;
  edgeSpanEndPct: number;
  /** Relative mouse sensitivity mapped to 400x300 panel pixels. */
  pointerSensitivity: number;
  /** Automatically pause edge-crossing while a fullscreen game/video is active. */
  pauseInFullscreen: boolean;
}

export interface ScreenControlStatusSnapshot {
  supported: boolean;
  active: boolean;
  captured: boolean;
  hotkeyRegistered: boolean;
  hotkey: string;
  pointerX: number;
  pointerY: number;
  lastError?: string;
}

export interface TerminalOverlayState {
  captured: boolean;
  pointer?: { x: number; y: number } | null;
  selection?: TerminalSelectionRange | null;
  toast?: string | null;
}

export interface TerminalPreset {
  id: string;
  label: string;
  /** Fixed payload written to PTY stdin ONLY when explicitly enabled and mapped by preset ID. */
  sequence: string;
}

export interface TerminalSettings {
  profile: TerminalProfileId;
  fontSize: TerminalFontSize;
  inverted: boolean;
  /** Default false (read-only mirror; BOOT scrolls). Must be explicitly enabled via authenticated Web UI. */
  bootPresetEnabled: boolean;
  activePresetId: string;
  presets: TerminalPreset[];
  cwd?: string;
  screenControl?: ScreenControlSettings;
}

export function createDefaultScreenControlSettings(): ScreenControlSettings {
  return {
    enabled: true,
    hotkey: "Ctrl+Alt+Space",
    edgeCrossingEnabled: true,
    edge: "bottom",
    edgeDwellMs: 180,
    edgeSpanStartPct: 20,
    edgeSpanEndPct: 80,
    pointerSensitivity: 0.55,
    pauseInFullscreen: true,
  };
}

export interface TerminalGeometry {
  cols: number;
  rows: number;
  cellW: number;
  cellH: number;
  fontPx: number;
  headerH: number;
}

export interface TerminalStatusSnapshot {
  running: boolean;
  pid: number | null;
  profile: TerminalProfileId;
  shellPath: string;
  cwd: string;
  cols: number;
  rows: number;
  altBuffer: boolean;
  scrollOffset: number;
  maxScrollOffset: number;
  bootPresetEnabled: boolean;
  activePresetId: string;
  screenCaptured: boolean;
  lastExitCode: number | null;
  lastError?: string;
  outputSeq: number;
}

export const TERMINAL_GEOMETRIES: Record<TerminalFontSize, TerminalGeometry> = {
  small: { cols: 64, rows: 19, cellW: 6, cellH: 14, fontPx: 11, headerH: 22 },
  medium: { cols: 50, rows: 16, cellW: 8, cellH: 17, fontPx: 14.5, headerH: 22 },
  large: { cols: 44, rows: 13, cellW: 9, cellH: 21, fontPx: 16, headerH: 22 },
};

export function createDefaultTerminalSettings(): TerminalSettings {
  return {
    profile: "pwsh",
    fontSize: "medium",
    inverted: false,
    bootPresetEnabled: false,
    activePresetId: "preset-enter",
    cwd: resolveDefaultWorkspaceDir(),
    screenControl: createDefaultScreenControlSettings(),
    presets: [
      { id: "preset-enter", label: "回车确认 (Enter)", sequence: "\r" },
      { id: "preset-ctrlc", label: "中断当前命令 (Ctrl+C)", sequence: "\x03" },
      { id: "preset-clear", label: "清屏 (Ctrl+L)", sequence: "\x0c" },
    ],
  };
}

/**
 * Strict environment variable allowlist for managed PTY child processes (DEVELOPMENT_PLAN.md §4.6).
 * Explicitly strips all API keys, gateway credentials, tokens, and rlcd-deck secrets!
 */
const SAFE_ENV_ALLOWLIST = new Set([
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
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "PSMODULEPATH",
]);

const FORBIDDEN_KEY_PATTERN =
  /KEY|TOKEN|SECRET|PASS|AUTH|CRED|COOKIE|DEEPSEEK|MOSS|OPENAI|ANTHROPIC|ANTIGRAVITY|RLCD_DECK/i;

export function buildSafePtyEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (typeof v !== "string") continue;
    const upper = k.toUpperCase();
    if (FORBIDDEN_KEY_PATTERN.test(upper)) continue;
    if (!SAFE_ENV_ALLOWLIST.has(upper)) continue;
    out[k] = v;
  }
  out["TERM"] = "xterm-256color";
  out["COLORTERM"] = "truecolor";
  out["LANG"] = "en_US.UTF-8";
  out["LC_ALL"] = "en_US.UTF-8";
  return out;
}
