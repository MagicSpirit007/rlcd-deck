import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as pty from "node-pty";
import xtermHeadless from "@xterm/headless";
import type { ThemeId } from "../skills/store.js";
import type { PageLayout } from "../renderer/layout.js";
import { TerminalCanvasRenderer, type RenderedTerminalFrame } from "../renderer/terminal-renderer.js";
import {
  buildSafePtyEnv,
  createDefaultScreenControlSettings,
  createDefaultTerminalSettings,
  TERMINAL_GEOMETRIES,
  type TerminalFontSize,
  type TerminalOverlayState,
  type TerminalProfileId,
  type TerminalSettings,
  type TerminalStatusSnapshot,
} from "./types.js";
import { ensureWorkspaceReady } from "./workspace.js";
import {
  encodeKeyToVt,
  encodePasteText,
  encodeSgrMouseEvent,
  extractSelectionFromCellGrid,
  pixelToTerminalCell,
  type MouseTrackingMode,
  type TerminalCellCoord,
  type TerminalInputModes,
  type TerminalKeyInput,
  type TerminalSelectionRange,
} from "./vt-input.js";

const { Terminal } = xtermHeadless;

function resolveExecutable(candidates: string[]): string | null {
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      // ignore
    }
  }
  const pathDirs = (process.env["PATH"] ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const c of candidates) {
      if (path.isAbsolute(c)) continue;
      const full = path.join(dir, c);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

export function resolveTerminalCommand(
  profile: TerminalProfileId,
  cwd?: string,
): {
  file: string;
  args: string[];
} {
  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"] ?? path.join(os.homedir(), "AppData", "Local");
    const appData = process.env["APPDATA"] ?? path.join(os.homedir(), "AppData", "Roaming");
    const pwsh7Path = resolveExecutable([
      path.join(localAppData, "Microsoft", "WindowsApps", "pwsh.exe"),
      "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      "pwsh.exe",
    ]);
    const winPsPath =
      resolveExecutable([
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        "powershell.exe",
      ]) ?? "powershell.exe";
    const pwshPath = pwsh7Path ?? winPsPath;

    if (profile === "pi") {
      const piCmd = resolveExecutable([
        path.join(appData, "npm", "pi.cmd"),
        "pi.cmd",
      ]);
      if (piCmd) {
        // /d disables cmd.exe AutoRun scripts that might unexpectedly reset cwd to C:\Windows
        return { file: "cmd.exe", args: ["/d", "/c", piCmd] };
      }
      const piPs1 = resolveExecutable([
        path.join(appData, "npm", "pi.ps1"),
        "pi.ps1",
      ]);
      if (piPs1) {
        return { file: pwshPath, args: ["-NoLogo", "-File", piPs1] };
      }
      return { file: pwshPath, args: ["-NoLogo", "-Command", "pi"] };
    }

    if (pwsh7Path) {
      return {
        file: pwsh7Path,
        args: cwd ? ["-NoLogo", "-WorkingDirectory", cwd] : ["-NoLogo"],
      };
    }
    if (cwd) {
      const escaped = cwd.replace(/'/g, "''");
      return {
        file: winPsPath,
        args: ["-NoLogo", "-NoExit", "-Command", `Set-Location -LiteralPath '${escaped}'`],
      };
    }
    return { file: winPsPath, args: ["-NoLogo"] };
  }

  if (profile === "pi") {
    return { file: "pi", args: [] };
  }
  return { file: process.env["SHELL"] || "/bin/bash", args: [] };
}

/**
 * Companion-hosted PTY session + `@xterm/headless` VT100/xterm emulator + 1-bit canvas renderer.
 * Security & Lifecycle invariants (DEVELOPMENT_PLAN.md §4.6 & §6 M2):
 *  - Passes strictly allowlisted environment variables (NO API keys/tokens).
 *  - Read-only mirror by default; BOOT triggers scroll unless user explicitly enables preset mapping.
 *  - Device input ONLY triggers preset execution by server-side preset ID (never arbitrary command text).
 *  - Cleanly kills ONLY its own managed PTY process on stop/restart/shutdown.
 */
export class ManagedTerminalManager extends EventEmitter {
  private settings: TerminalSettings;
  private term: InstanceType<typeof Terminal>;
  private readonly renderer = new TerminalCanvasRenderer();

  private ptyProc: pty.IPty | null = null;
  private shellPath = "";
  private activeCwd = "";
  private scrollOffset = 0;
  private lastExitCode: number | null = null;
  private lastError?: string;
  private dirty = true;
  private disposed = false;
  private outputSeq = 0;

  // Secondary-screen takeover overlay state (cursor, selection, temporary toast)
  private overlay: TerminalOverlayState = {
    captured: false,
    pointer: null,
    selection: null,
    toast: null,
  };
  private selectingAnchor: TerminalCellCoord | null = null;
  private mousePressedButton: 0 | 1 | 2 | null = null;
  private toastTimer: NodeJS.Timeout | null = null;

  // Replay guard: tracks last executed (linkId, modeId, eventId) for safe preset execution
  private lastPresetLinkId = "";
  private lastPresetEventId = 0;

  constructor(initialSettings?: Partial<TerminalSettings>) {
    super();
    const def = createDefaultTerminalSettings();
    this.settings = {
      ...def,
      ...(initialSettings ?? {}),
      screenControl: {
        ...createDefaultScreenControlSettings(),
        ...(initialSettings?.screenControl ?? {}),
      },
    };
    this.activeCwd = this.settings.cwd ?? def.cwd ?? os.homedir();
    const geom = TERMINAL_GEOMETRIES[this.settings.fontSize];
    this.term = new Terminal({
      cols: geom.cols,
      rows: geom.rows,
      scrollback: 1000,
      allowProposedApi: true,
    });
  }

  getSettings(): TerminalSettings {
    return structuredClone(this.settings);
  }

  updateSettings(patch: Partial<TerminalSettings>): TerminalSettings {
    const prevFont = this.settings.fontSize;
    const prevProfile = this.settings.profile;
    const prevCwd = this.settings.cwd ?? "";
    this.settings = {
      ...this.settings,
      ...patch,
      screenControl: {
        ...createDefaultScreenControlSettings(),
        ...(this.settings.screenControl ?? {}),
        ...(patch.screenControl ?? {}),
      },
      presets: Array.isArray(patch.presets)
        ? patch.presets
            .filter((p) => p && typeof p.id === "string" && typeof p.sequence === "string")
            .slice(0, 16)
            .map((p) => ({
              id: p.id.trim().slice(0, 32),
              label: (p.label ?? p.id).trim().slice(0, 48),
              sequence: p.sequence.slice(0, 128),
            }))
        : this.settings.presets,
    };

    if (typeof patch.cwd === "string" && patch.cwd.trim()) {
      const ws = ensureWorkspaceReady(patch.cwd);
      this.settings.cwd = ws.dir;
      this.activeCwd = ws.dir;
    }

    if (this.settings.fontSize !== prevFont) {
      this.applyFontGeometry(this.settings.fontSize);
    }
    this.dirty = true;
    this.emit("updated");

    const cwdChanged = (this.settings.cwd ?? "") !== prevCwd;
    if (this.ptyProc && (this.settings.profile !== prevProfile || cwdChanged)) {
      this.restart();
    }
    return this.getSettings();
  }

  private applyFontGeometry(fontSize: TerminalFontSize): void {
    if (this.disposed) return;
    const geom = TERMINAL_GEOMETRIES[fontSize];
    this.term.resize(geom.cols, geom.rows);
    if (this.ptyProc) {
      try {
        this.ptyProc.resize(geom.cols, geom.rows);
      } catch {
        // ignore resize race on exiting PTY
      }
    }
    this.scrollOffset = 0;
    this.dirty = true;
  }

  start(overrideCmd?: { file: string; args: string[]; cwd?: string }): TerminalStatusSnapshot {
    if (this.disposed || this.ptyProc) return this.getStatus();

    const geom = TERMINAL_GEOMETRIES[this.settings.fontSize];
    this.term.reset();
    this.term.resize(geom.cols, geom.rows);
    this.scrollOffset = 0;
    this.lastExitCode = null;
    this.lastError = undefined;

    const ws = ensureWorkspaceReady(overrideCmd?.cwd ?? this.settings.cwd);
    const cwd = ws.dir;
    this.activeCwd = cwd;
    const cmd = overrideCmd ?? resolveTerminalCommand(this.settings.profile, cwd);
    this.shellPath = cmd.file;
    const safeEnv = buildSafePtyEnv(process.env);

    try {
      const proc = pty.spawn(cmd.file, cmd.args, {
        name: "xterm-256color",
        cols: geom.cols,
        rows: geom.rows,
        cwd,
        env: safeEnv,
      });
      this.ptyProc = proc;

      proc.onData((data) => {
        if (this.ptyProc !== proc) return;
        this.feedOutput(data);
      });

      proc.onExit(({ exitCode }) => {
        if (this.ptyProc !== proc) return;
        this.ptyProc = null;
        this.lastExitCode = exitCode;
        this.feedOutput(`\r\n\x1b[7m[进程已退出 exit=${exitCode} · 可在配置台重启]\x1b[0m\r\n`);
        this.emit("exit", exitCode);
      });

      this.dirty = true;
      this.emit("updated");
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.feedOutput(`\r\n[启动失败: ${this.lastError}]\r\n`);
      this.emit("updated");
    }

    return this.getStatus();
  }

  restart(overrideCmd?: { file: string; args: string[]; cwd?: string }): TerminalStatusSnapshot {
    this.stop();
    return this.start(overrideCmd);
  }

  stop(): void {
    const proc = this.ptyProc;
    this.ptyProc = null;
    if (!proc) return;
    try {
      proc.kill();
    } catch {
      // ignore
    }
    this.dirty = true;
    this.emit("updated");
  }

  /**
   * Feed raw ANSI/VT100 bytes directly into `@xterm/headless` (also used for deterministic fixture replay!).
   */
  feedOutput(data: string | Uint8Array): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return new Promise((resolve) => {
      this.term.write(data, () => {
        if (this.disposed) {
          resolve();
          return;
        }
        this.dirty = true;
        this.outputSeq += 1;
        this.emit("output");
        resolve();
      });
    });
  }

  /**
   * Write interactive input from the authenticated local Web console or Win32 takeover controller.
   */
  writeFromConsole(data: string): boolean {
    if (!this.ptyProc) return false;
    this.scrollOffset = 0;
    this.overlay.selection = null;
    this.ptyProc.write(data);
    return true;
  }

  getInputModes(): TerminalInputModes {
    if (this.disposed) {
      return {
        mouseTrackingMode: "none",
        bracketedPasteMode: false,
        applicationCursorKeysMode: false,
      };
    }
    const modes = this.term.modes as unknown as {
      mouseTrackingMode?: MouseTrackingMode;
      bracketedPasteMode?: boolean;
      applicationCursorKeysMode?: boolean;
    };
    return {
      mouseTrackingMode: modes?.mouseTrackingMode ?? "none",
      bracketedPasteMode: Boolean(modes?.bracketedPasteMode),
      applicationCursorKeysMode: Boolean(modes?.applicationCursorKeysMode),
    };
  }

  setOverlayState(patch: Partial<TerminalOverlayState>): void {
    this.overlay = { ...this.overlay, ...patch };
    if (patch.captured === false) {
      this.overlay.pointer = null;
      this.overlay.selection = null;
      this.selectingAnchor = null;
      this.mousePressedButton = null;
    }
    this.dirty = true;
    this.emit("updated");
  }

  flashOverlayToast(text: string, durationMs = 1300): void {
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.overlay.toast = text;
    this.dirty = true;
    this.emit("updated");
    this.toastTimer = setTimeout(() => {
      this.toastTimer = null;
      this.overlay.toast = null;
      this.dirty = true;
      this.emit("updated");
    }, durationMs);
    this.toastTimer.unref?.();
  }

  handleInteractiveKey(evt: TerminalKeyInput, onlySpecialOrCombo = false): boolean {
    if (!this.ptyProc) return false;
    const modes = this.getInputModes();
    const seq = encodeKeyToVt(
      { ...evt, appCursor: modes.applicationCursorKeysMode },
      { onlySpecialOrCombo },
    );
    if (!seq) return false;
    return this.writeFromConsole(seq);
  }

  pasteText(text: string): boolean {
    if (!this.ptyProc || !text) return false;
    const modes = this.getInputModes();
    const payload = encodePasteText(text, modes.bracketedPasteMode);
    if (!payload) return false;
    const ok = this.writeFromConsole(payload);
    if (ok) this.flashOverlayToast("已粘贴", 900);
    return ok;
  }

  scrollByLines(deltaLines: number): number {
    if (this.disposed || this.isAltBuffer()) return 0;
    const buf = this.term.buffer.active;
    const maxScroll = Math.max(0, buf.baseY);
    const next = Math.max(0, Math.min(maxScroll, this.scrollOffset + deltaLines));
    if (next !== this.scrollOffset) {
      this.scrollOffset = next;
      this.dirty = true;
      this.emit("updated");
    }
    return this.scrollOffset;
  }

  extractSelectionText(sel: TerminalSelectionRange): string {
    if (this.disposed) return "";
    const buf = this.term.buffer.active;
    const startLine = Math.max(0, buf.baseY - (this.isAltBuffer() ? 0 : this.scrollOffset));
    const grid: Array<Array<{ char: string; width: number }>> = [];
    const reusable = buf.getNullCell();
    for (let r = 0; r < this.term.rows; r++) {
      const line = buf.getLine(startLine + r);
      const rowCells: Array<{ char: string; width: number }> = [];
      for (let c = 0; c < this.term.cols; c++) {
        const cell = line?.getCell(c, reusable);
        if (!cell) {
          rowCells.push({ char: " ", width: 1 });
        } else {
          rowCells.push({ char: cell.getChars() || " ", width: cell.getWidth() });
        }
      }
      grid.push(rowCells);
    }
    return extractSelectionFromCellGrid(grid, sel);
  }

  handlePointerMove(
    px: number,
    py: number,
    mods?: { ctrl?: boolean; alt?: boolean; shift?: boolean },
  ): void {
    this.overlay.pointer = { x: px, y: py };
    const geom = TERMINAL_GEOMETRIES[this.settings.fontSize];
    const cell = pixelToTerminalCell(px, py, geom, this.term.cols, this.term.rows);
    const modes = this.getInputModes();
    const useSgrMouse = modes.mouseTrackingMode !== "none" && !mods?.shift;

    if (useSgrMouse && cell && this.ptyProc) {
      if (this.mousePressedButton !== null && (modes.mouseTrackingMode === "drag" || modes.mouseTrackingMode === "any")) {
        this.ptyProc.write(
          encodeSgrMouseEvent({
            button: this.mousePressedButton,
            action: "move",
            col0: cell.col,
            row0: cell.row,
            ...mods,
          }),
        );
      } else if (modes.mouseTrackingMode === "any") {
        this.ptyProc.write(
          encodeSgrMouseEvent({
            button: "move",
            action: "move",
            col0: cell.col,
            row0: cell.row,
            ...mods,
          }),
        );
      }
    } else if (this.selectingAnchor && cell) {
      this.overlay.selection = { start: this.selectingAnchor, end: cell };
    }

    this.dirty = true;
    this.emit("updated");
  }

  handlePointerButton(
    button: 0 | 1 | 2,
    action: "press" | "release",
    px: number,
    py: number,
    mods?: { ctrl?: boolean; alt?: boolean; shift?: boolean },
  ): { copiedText?: string; requestPaste?: boolean } {
    this.overlay.pointer = { x: px, y: py };
    const geom = TERMINAL_GEOMETRIES[this.settings.fontSize];
    const cell = pixelToTerminalCell(px, py, geom, this.term.cols, this.term.rows);
    const modes = this.getInputModes();
    const useSgrMouse = modes.mouseTrackingMode !== "none" && !mods?.shift;

    if (useSgrMouse && cell && this.ptyProc) {
      this.mousePressedButton = action === "press" ? button : null;
      this.ptyProc.write(
        encodeSgrMouseEvent({
          button,
          action,
          col0: cell.col,
          row0: cell.row,
          ...mods,
        }),
      );
      this.dirty = true;
      this.emit("updated");
      return {};
    }

    // Normal shell (or Shift-override): left-drag selects & copies, right-click pastes
    if (button === 0) {
      if (action === "press") {
        this.selectingAnchor = cell;
        this.overlay.selection = cell ? { start: cell, end: cell } : null;
        this.dirty = true;
        this.emit("updated");
        return {};
      }
      // release
      let copiedText = "";
      if (this.selectingAnchor && cell) {
        const sel: TerminalSelectionRange = { start: this.selectingAnchor, end: cell };
        const moved =
          sel.start.col !== sel.end.col || sel.start.row !== sel.end.row;
        if (moved) {
          copiedText = this.extractSelectionText(sel);
        }
      }
      this.selectingAnchor = null;
      this.overlay.selection = null;
      if (copiedText) {
        this.flashOverlayToast("已复制", 1100);
      } else {
        this.dirty = true;
        this.emit("updated");
      }
      return copiedText ? { copiedText } : {};
    }

    if (button === 2 && action === "press") {
      return { requestPaste: true };
    }

    return {};
  }

  handlePointerWheel(
    delta: number,
    px: number,
    py: number,
    mods?: { ctrl?: boolean; alt?: boolean; shift?: boolean },
  ): void {
    const geom = TERMINAL_GEOMETRIES[this.settings.fontSize];
    const cell = pixelToTerminalCell(px, py, geom, this.term.cols, this.term.rows);
    const modes = this.getInputModes();
    const useSgrMouse = modes.mouseTrackingMode !== "none" && !mods?.shift;

    if (useSgrMouse && cell && this.ptyProc) {
      this.ptyProc.write(
        encodeSgrMouseEvent({
          button: delta > 0 ? "wheel_up" : "wheel_down",
          action: "press",
          col0: cell.col,
          row0: cell.row,
          ...mods,
        }),
      );
      return;
    }

    if (this.isAltBuffer() && this.ptyProc) {
      // Fallback for alt-screen TUIs that expect arrow keys on wheel
      const seq = delta > 0 ? "\x1b[A\x1b[A\x1b[A" : "\x1b[B\x1b[B\x1b[B";
      this.ptyProc.write(seq);
      return;
    }

    this.scrollByLines(delta > 0 ? 3 : -3);
  }

  /**
   * Default safe BOOT short-press behavior: page scroll through normal buffer (read-only).
   */
  scrollPage(): number {
    if (this.disposed) return 0;
    const buf = this.term.buffer.active;
    if (this.isAltBuffer()) {
      this.scrollOffset = 0;
      return 0;
    }
    const maxScroll = Math.max(0, buf.baseY);
    if (maxScroll === 0) {
      this.scrollOffset = 0;
      return 0;
    }
    const pageStep = Math.max(1, this.term.rows - 2);
    if (this.scrollOffset >= maxScroll) {
      // Wrap back to live bottom
      this.scrollOffset = 0;
    } else {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + pageStep);
    }
    this.dirty = true;
    this.emit("updated");
    return this.scrollOffset;
  }

  /**
   * Handle board BOOT short press strictly according to M2 safety boundaries:
   *  - Deduplicates by (linkId, eventId) so replayed or stale events NEVER double-fire.
   *  - When `bootPresetEnabled` is false (default), ONLY scrolls (never writes to PTY).
   *  - When explicitly enabled, maps ONLY the configured server-side `activePresetId` to its fixed sequence.
   */
  handleBoardBootShort(meta: { linkId: string; eventId: number }): {
    action: "scroll" | "preset" | "ignored_duplicate" | "ignored_stopped";
    presetId?: string;
    scrollOffset?: number;
  } {
    if (meta.linkId !== this.lastPresetLinkId) {
      this.lastPresetLinkId = meta.linkId;
      this.lastPresetEventId = 0;
    }
    if (meta.eventId > 0 && meta.eventId <= this.lastPresetEventId) {
      return { action: "ignored_duplicate" };
    }
    if (meta.eventId > 0) {
      this.lastPresetEventId = meta.eventId;
    }

    if (!this.settings.bootPresetEnabled) {
      const off = this.scrollPage();
      return { action: "scroll", scrollOffset: off };
    }

    if (!this.ptyProc) {
      return { action: "ignored_stopped" };
    }

    const preset = this.settings.presets.find((p) => p.id === this.settings.activePresetId);
    if (!preset) {
      const off = this.scrollPage();
      return { action: "scroll", scrollOffset: off };
    }

    this.scrollOffset = 0;
    this.ptyProc.write(preset.sequence);
    this.dirty = true;
    this.emit("preset_executed", { presetId: preset.id, linkId: meta.linkId, eventId: meta.eventId });
    return { action: "preset", presetId: preset.id };
  }

  isAltBuffer(): boolean {
    if (this.disposed) return false;
    return this.term.buffer.active.type === "alternate";
  }

  isDirty(): boolean {
    return !this.disposed && this.dirty;
  }

  clearDirty(): void {
    this.dirty = false;
  }

  getStatus(): TerminalStatusSnapshot {
    if (this.disposed) {
      const geom = TERMINAL_GEOMETRIES[this.settings.fontSize];
      return {
        running: false,
        pid: null,
        profile: this.settings.profile,
        shellPath: this.shellPath,
        cwd: this.activeCwd,
        cols: geom.cols,
        rows: geom.rows,
        altBuffer: false,
        scrollOffset: 0,
        maxScrollOffset: 0,
        bootPresetEnabled: this.settings.bootPresetEnabled,
        activePresetId: this.settings.activePresetId,
        screenCaptured: false,
        lastExitCode: this.lastExitCode,
        lastError: this.lastError,
        outputSeq: this.outputSeq,
      };
    }
    const buf = this.term.buffer.active;
    const alt = buf.type === "alternate";
    return {
      running: this.ptyProc !== null,
      pid: this.ptyProc ? this.ptyProc.pid : null,
      profile: this.settings.profile,
      shellPath: this.shellPath,
      cwd: this.activeCwd,
      cols: this.term.cols,
      rows: this.term.rows,
      altBuffer: alt,
      scrollOffset: alt ? 0 : this.scrollOffset,
      maxScrollOffset: alt ? 0 : Math.max(0, buf.baseY),
      bootPresetEnabled: this.settings.bootPresetEnabled,
      activePresetId: this.settings.activePresetId,
      screenCaptured: this.overlay.captured,
      lastExitCode: this.lastExitCode,
      lastError: this.lastError,
      outputSeq: this.outputSeq,
    };
  }

  renderFrame(
    theme: ThemeId,
    connected: boolean,
    needPng = false,
    transportLabel: "USB" | "WSS" = "USB",
    layout?: PageLayout,
  ): RenderedTerminalFrame {
    const frame = this.renderer.render(this.term, this.getStatus(), {
      fontSize: this.settings.fontSize,
      inverted: this.settings.inverted,
      theme,
      connected,
      transportLabel,
      layout,
      releaseHotkey: this.settings.screenControl?.hotkey,
      needPng,
      overlay: this.overlay,
    });
    // A Web preview must not consume an update waiting for the USB frame pump.
    if (!needPng) this.dirty = false;
    return frame;
  }

  /**
   * Read visible terminal lines as plain text (useful for unit test assertions on CJK/alt-screen/TUI).
   */
  getVisibleTextLines(): string[] {
    if (this.disposed) return [];
    const buf = this.term.buffer.active;
    const start = Math.max(0, buf.baseY - (this.isAltBuffer() ? 0 : this.scrollOffset));
    const lines: string[] = [];
    for (let r = 0; r < this.term.rows; r++) {
      const line = buf.getLine(start + r);
      lines.push(line ? line.translateToString(true) : "");
    }
    return lines;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.stop();
    this.term.dispose();
  }
}
