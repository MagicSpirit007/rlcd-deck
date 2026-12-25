import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureWorkspaceReady,
  openTargetOnPc,
  resolveUserPathAlias,
} from "../src/terminal/workspace.js";
import {
  encodeKeyToVt,
  encodePasteText,
  encodeSgrMouseEvent,
  extractSelectionFromCellGrid,
  pixelToTerminalCell,
  VK_RETURN,
  VK_UP,
} from "../src/terminal/vt-input.js";
import {
  EdgeCrossingStateMachine,
  MOD_ALT,
  MOD_CONTROL,
  MOD_NOREPEAT,
  parseHotkeySpec,
} from "../src/terminal/screen-control.js";
import {
  ManagedTerminalManager,
  resolveTerminalCommand,
} from "../src/terminal/pty-manager.js";
import {
  createDefaultScreenControlSettings,
  TERMINAL_GEOMETRIES,
} from "../src/terminal/types.js";
import { ST7305_FRAME_BYTES } from "../src/transport/protocol.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("D: Workspace management & safe PC target opening", () => {
  it("auto-creates workspace directory, seeds AGENTS.md once, and never overwrites user edits", () => {
    const base = makeTempDir("rlcd-ws-");
    const wsDir = path.join(base, "RLCD-Workspace");

    const first = ensureWorkspaceReady(wsDir);
    expect(first.dir).toBe(path.resolve(wsDir));
    expect(first.created).toBe(true);
    expect(first.agentsSeeded).toBe(true);
    expect(first.fallbackUsed).toBe(false);

    const agentsFile = path.join(wsDir, "AGENTS.md");
    expect(fs.existsSync(agentsFile)).toBe(true);

    // Customize AGENTS.md and re-run ensureWorkspaceReady
    fs.writeFileSync(agentsFile, "# Custom User Rules\nKeep me intact.\n", "utf8");
    const second = ensureWorkspaceReady(wsDir);
    expect(second.created).toBe(false);
    expect(second.agentsSeeded).toBe(false);
    expect(fs.readFileSync(agentsFile, "utf8")).toContain("Custom User Rules");
  });

  it("resolves spoken Chinese/English aliases and validates targets in dry-run openTargetOnPc", async () => {
    const ws = makeTempDir("rlcd-open-");
    const note = path.join(ws, "todo.md");
    fs.writeFileSync(note, "- test\n", "utf8");

    expect(resolveUserPathAlias("工作区", ws)).toBe(ws);
    expect(resolveUserPathAlias("workspace/todo.md", ws)).toBe(note);
    expect(resolveUserPathAlias("todo.md", ws)).toBe(note);

    const folderRes = await openTargetOnPc("工作区", ws, "auto", { dryRun: true });
    expect(folderRes.ok).toBe(true);
    expect(folderRes.kind).toBe("folder");
    expect(folderRes.resolved).toBe(fs.realpathSync.native(ws));

    const fileRes = await openTargetOnPc("todo.md", ws, "auto", { dryRun: true });
    expect(fileRes.ok).toBe(true);
    expect(fileRes.kind).toBe("file");

    const appRes = await openTargetOnPc("记事本", ws, "auto", { dryRun: true });
    expect(appRes.ok).toBe(true);
    expect(appRes.kind).toBe("app");
    expect(appRes.resolved).toBe("notepad.exe");

    const urlRes = await openTargetOnPc("https://example.com", ws, "auto", { dryRun: true });
    expect(urlRes.ok).toBe(true);
    expect(urlRes.kind).toBe("url");

    const badUrl = await openTargetOnPc("javascript:alert(1)", ws, "url", { dryRun: true });
    expect(badUrl.ok).toBe(false);

    const missing = await openTargetOnPc("definitely-not-existing-file-xyz.txt", ws, "path", {
      dryRun: true,
    });
    expect(missing.ok).toBe(false);
  });

  it("passes explicit working directory / anti-AutoRun flags in resolveTerminalCommand", () => {
    if (process.platform === "win32") {
      const pwshCmd = resolveTerminalCommand("pwsh", "D:\\RLCD-Workspace");
      expect(pwshCmd.args.join(" ")).toContain("D:\\RLCD-Workspace");
      const piCmd = resolveTerminalCommand("pi", "D:\\RLCD-Workspace");
      if (piCmd.file.toLowerCase() === "cmd.exe") {
        expect(piCmd.args[0]).toBe("/d");
      }
    }
  });
});

describe("VT100/xterm keyboard, SGR mouse, paste, and selection encoding", () => {
  it("encodes special keys, Ctrl/Alt combos, and respects onlySpecialOrCombo for Win32 WM_KEYDOWN", () => {
    expect(encodeKeyToVt({ key: "ArrowUp" })).toBe("\x1b[A");
    expect(encodeKeyToVt({ key: "ArrowUp", appCursor: true })).toBe("\x1bOA");
    expect(encodeKeyToVt({ key: "ArrowRight", ctrl: true })).toBe("\x1b[1;5C");
    expect(encodeKeyToVt({ key: "Tab", shift: true })).toBe("\x1b[Z");
    expect(encodeKeyToVt({ key: "c", ctrl: true })).toBe("\x03");
    expect(encodeKeyToVt({ key: "l", ctrl: true })).toBe("\x0c");
    expect(encodeKeyToVt({ key: "x", alt: true })).toBe("\x1bx");
    expect(encodeKeyToVt({ vk: VK_RETURN }, { onlySpecialOrCombo: true })).toBe("\r");
    expect(encodeKeyToVt({ vk: VK_UP }, { onlySpecialOrCombo: true })).toBe("\x1b[A");
    // Plain letter skipped on Win32 WM_KEYDOWN so WM_CHAR handles IME & keyboard layout cleanly
    expect(encodeKeyToVt({ vk: 0x41 }, { onlySpecialOrCombo: true })).toBeNull();
    // Plain letter emitted when called from browser keydown
    expect(encodeKeyToVt({ key: "a" }, { onlySpecialOrCombo: false })).toBe("a");
  });

  it("encodes SGR 1006 mouse events and bracketed paste safely", () => {
    expect(
      encodeSgrMouseEvent({ button: 0, action: "press", col0: 4, row0: 2 }),
    ).toBe("\x1b[<0;5;3M");
    expect(
      encodeSgrMouseEvent({ button: 0, action: "release", col0: 4, row0: 2 }),
    ).toBe("\x1b[<0;5;3m");
    expect(
      encodeSgrMouseEvent({ button: "wheel_up", action: "press", col0: 0, row0: 0 }),
    ).toBe("\x1b[<64;1;1M");

    expect(encodePasteText("echo hi\r\nls", false)).toBe("echo hi\rls");
    expect(encodePasteText("safe\x1b[201~inject", true)).toBe("\x1b[200~safeinject\x1b[201~");
  });

  it("maps 400x300 pixels to terminal cells and extracts CJK-aware selections", () => {
    const geom = TERMINAL_GEOMETRIES.medium;
    // Header bar (y < 24) returns null
    expect(pixelToTerminalCell(50, 10, geom, geom.cols, geom.rows)).toBeNull();
    // Top-left cell
    const topLeft = pixelToTerminalCell(2, geom.headerH + 3, geom, geom.cols, geom.rows);
    expect(topLeft).toEqual({ col: 0, row: 0 });

    const grid = [
      [
        { char: "你", width: 2 },
        { char: "", width: 0 },
        { char: "好", width: 2 },
        { char: "", width: 0 },
        { char: "P", width: 1 },
        { char: "i", width: 1 },
      ],
    ];
    const extracted = extractSelectionFromCellGrid(grid, {
      start: { col: 0, row: 0 },
      end: { col: 5, row: 0 },
    });
    expect(extracted).toBe("你好Pi");
  });
});

describe("Win32 edge-crossing state machine & hotkey parser", () => {
  it("parses hotkeys and enforces modifier safety on bare letters", () => {
    const hk = parseHotkeySpec("Ctrl+Alt+Space");
    expect(hk.modifiers).toBe(MOD_CONTROL | MOD_ALT | MOD_NOREPEAT);
    expect(hk.vk).toBe(0x20);
    expect(hk.normalized).toBe("Ctrl+Alt+Space");

    const backtick = parseHotkeySpec("Alt+`");
    expect(backtick.modifiers).toBe(MOD_ALT | MOD_NOREPEAT);
    expect(backtick.vk).toBe(0xc0);

    const bare = parseHotkeySpec("a");
    expect(bare.modifiers & MOD_CONTROL).toBeTruthy();
  });

  it("enforces edge span, dwell timing, fullscreen pause, return edge, and post-exit cooldown", () => {
    const fsm = new EdgeCrossingStateMachine();
    const settings = createDefaultScreenControlSettings();
    const monitor = { left: 0, top: 0, right: 1920, bottom: 1080 };

    // Corner x=50 is outside default 20%..80% span -> never triggers (avoids Start button!)
    expect(
      fsm.sample({ x: 50, y: 1079, monitor, nowMs: 1000, isFullscreen: false, captured: false, settings }),
    ).toEqual({ action: "none" });

    // Fullscreen app active -> never triggers
    expect(
      fsm.sample({ x: 960, y: 1079, monitor, nowMs: 1000, isFullscreen: true, captured: false, settings }),
    ).toEqual({ action: "none" });

    // Center bottom edge: starts dwell at t=2000, not yet elapsed at t=2100, triggers at t=2200
    expect(
      fsm.sample({ x: 960, y: 1079, monitor, nowMs: 2000, isFullscreen: false, captured: false, settings }),
    ).toEqual({ action: "none" });
    expect(
      fsm.sample({ x: 960, y: 1079, monitor, nowMs: 2100, isFullscreen: false, captured: false, settings }),
    ).toEqual({ action: "none" });

    const entered = fsm.sample({
      x: 960,
      y: 1079,
      monitor,
      nowMs: 2200,
      isFullscreen: false,
      captured: false,
      settings,
    });
    expect(entered.action).toBe("enter");

    // Moving pointer upward past top of RLCD exits back to main monitor
    const moved = fsm.stepPointer(200, 10, 0, -40, "bottom", 0.55);
    expect(moved.exited).toBe(true);

    // Cooldown prevents immediate bounce back into RLCD
    fsm.armCooldown(2500, 450);
    expect(
      fsm.sample({ x: 960, y: 1079, monitor, nowMs: 2800, isFullscreen: false, captured: false, settings }),
    ).toEqual({ action: "none" });
  });
});

describe("Terminal renderer 1-bit pointer, selection highlight, and takeover badge", () => {
  it("renders valid 15000B ST7305 frames with distinct pixels when captured + pointer + selection active", async () => {
    const ws = makeTempDir("rlcd-term-render-");
    const mgr = new ManagedTerminalManager({ cwd: ws, fontSize: "medium" });
    try {
      await mgr.feedOutput("PS D:\\RLCD-Workspace> echo hello 中文测试\r\nhello 中文测试\r\n");
      const baseFrame = mgr.renderFrame("ascii", true, false, "USB");
      expect(baseFrame.fb.length).toBe(ST7305_FRAME_BYTES);

      mgr.setOverlayState({
        captured: true,
        pointer: { x: 180, y: 120 },
        selection: { start: { col: 0, row: 1 }, end: { col: 10, row: 1 } },
      });
      const capFrame = mgr.renderFrame("ascii", true, false, "USB");
      expect(capFrame.fb.length).toBe(ST7305_FRAME_BYTES);

      let diffBytes = 0;
      for (let i = 0; i < ST7305_FRAME_BYTES; i++) {
        if (baseFrame.fb[i] !== capFrame.fb[i]) diffBytes += 1;
      }
      expect(diffBytes).toBeGreaterThan(80);

      // Verify drag selection extracts text accurately from headless terminal
      const selected = mgr.extractSelectionText({
        start: { col: 0, row: 1 },
        end: { col: 12, row: 1 },
      });
      expect(selected).toContain("hello 中文");
    } finally {
      mgr.dispose();
    }
  });
});
