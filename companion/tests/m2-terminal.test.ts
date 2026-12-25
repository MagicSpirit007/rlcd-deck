import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CompanionApp } from "../src/companion-app.js";
import { ManagedTerminalManager, resolveTerminalCommand } from "../src/terminal/pty-manager.js";
import { buildSafePtyEnv } from "../src/terminal/types.js";
import { crc32IsoHdlc, ST7305_FRAME_BYTES } from "../src/transport/protocol.js";
import { LocalWebServer } from "../src/web/server.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("M2 Managed Terminal Security, ANSI/CJK/TUI Rendering, and Safe Presets", () => {
  it("buildSafePtyEnv strips all API keys, gateway secrets, and tokens", () => {
    const filtered = buildSafePtyEnv({
      PATH: "C:\\Windows\\System32",
      SYSTEMROOT: "C:\\Windows",
      DEEPSEEK_API_KEY: "sk-secret-deepseek",
      MOSS_API_KEY: "sk-secret-moss",
      OPENAI_API_KEY: "sk-secret-openai",
      ANTHROPIC_API_KEY: "sk-secret-claude",
      ANTIGRAVITY_CSRF_TOKEN: "csrf-secret",
      RLCD_DECK_BOOTSTRAP_TOKEN: "boot-secret",
      CUSTOM_MY_SECRET_TOKEN: "should-strip",
    });

    expect(filtered["PATH"]).toBe("C:\\Windows\\System32");
    expect(filtered["TERM"]).toBe("xterm-256color");
    expect(filtered["DEEPSEEK_API_KEY"]).toBeUndefined();
    expect(filtered["MOSS_API_KEY"]).toBeUndefined();
    expect(filtered["OPENAI_API_KEY"]).toBeUndefined();
    expect(filtered["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(filtered["ANTIGRAVITY_CSRF_TOKEN"]).toBeUndefined();
    expect(filtered["RLCD_DECK_BOOTSTRAP_TOKEN"]).toBeUndefined();
    expect(filtered["CUSTOM_MY_SECRET_TOKEN"]).toBeUndefined();
  });

  it("renders CJK wide chars, combining marks, box-drawing tables, inverse video, alternate screen, resize, and global invert", async () => {
    const mgr = new ManagedTerminalManager({ fontSize: "medium", inverted: false });
    cleanups.push(() => mgr.dispose());

    // Normal buffer with CJK table, combining char, inverse highlight
    await mgr.feedOutput(
      "┌──────────────────┬────────┐\r\n" +
        "│ 中文状态表格测试 │ \x1b[7m在线OK\x1b[0m │\r\n" +
        "├──────────────────┼────────┤\r\n" +
        "│ cafe\u0301 组合字符   │ 42.5ms │\r\n" +
        "└──────────────────┴────────┘\r\n",
    );

    const normalLines = mgr.getVisibleTextLines();
    expect(normalLines[1]).toContain("中文状态表格测试");
    expect(normalLines[1]).toContain("在线OK");
    expect(mgr.isAltBuffer()).toBe(false);

    const fNormal = mgr.renderFrame("ascii", true, true);
    expect(fNormal.fb.length).toBe(ST7305_FRAME_BYTES);
    expect(fNormal.png.length).toBeGreaterThan(500);

    // Global screen invert must flip monochrome output
    mgr.updateSettings({ inverted: true });
    const fInverted = mgr.renderFrame("ascii", true, false);
    expect(crc32IsoHdlc(fInverted.fb)).not.toBe(crc32IsoHdlc(fNormal.fb));
    mgr.updateSettings({ inverted: false });

    // Enter alternate screen buffer (ESC[?1049h) like TUI apps (pi / vim / htop)
    await mgr.feedOutput("\x1b[?1049h\x1b[2J\x1b[H\x1b[7m TUI ALTERNATE SCREEN 备用屏 \x1b[0m\r\n> Running pi TUI...\r\n");
    expect(mgr.isAltBuffer()).toBe(true);
    expect(mgr.getVisibleTextLines()[0]).toContain("TUI ALTERNATE SCREEN");
    const fAlt = mgr.renderFrame("ascii", true, false);
    expect(crc32IsoHdlc(fAlt.fb)).not.toBe(crc32IsoHdlc(fNormal.fb));

    // Exit alternate screen buffer (ESC[?1049l) -> restores original normal screen!
    await mgr.feedOutput("\x1b[?1049l");
    expect(mgr.isAltBuffer()).toBe(false);
    expect(mgr.getVisibleTextLines()[1]).toContain("中文状态表格测试");

    // Font size resize updates cols/rows cleanly
    mgr.updateSettings({ fontSize: "small" });
    expect(mgr.getStatus().cols).toBe(64);
    expect(mgr.getStatus().rows).toBe(19);
    mgr.updateSettings({ fontSize: "large" });
    expect(mgr.getStatus().cols).toBe(44);
    expect(mgr.getStatus().rows).toBe(13);
  });

  it("enforces safe BOOT scroll default, preset replay dedup, and ignores double-click/stale/unauth requests", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-m2-sec-"));
    const app = new CompanionApp({
      dataDir: tmpDir,
      autoConnectBound: false,
      enableCollectors: false,
    });
    const web = new LocalWebServer(app);
    const info = await web.listen(0);
    cleanups.push(async () => {
      await web.close();
      await app.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // Populate > 20 lines so scrollback exists
    let lines = "";
    for (let i = 1; i <= 35; i++) lines += `Line ${String(i).padStart(2, "0")} 中文滚屏日志\r\n`;
    await app.terminal.feedOutput(lines);
    await app.setActivePage("terminal");

    let executedPresets = 0;
    app.terminal.on("preset_executed", () => {
      executedPresets++;
    });

    // 1. Default bootPresetEnabled=false -> BOOT short ONLY scrolls, NEVER executes preset
    const r1 = app.terminal.handleBoardBootShort({ linkId: "link-A", eventId: 1 });
    expect(r1.action).toBe("scroll");
    expect(r1.scrollOffset).toBeGreaterThan(0);
    expect(executedPresets).toBe(0);

    // 2. Replayed eventId=1 must be ignored (deduped)
    const rReplay = app.terminal.handleBoardBootShort({ linkId: "link-A", eventId: 1 });
    expect(rReplay.action).toBe("ignored_duplicate");

    // 3. Double-click BOOT on terminal page must NEVER execute preset or scroll
    await app.handleBoardInput({ gesture: "boot_double", event_id: 2 });
    expect(executedPresets).toBe(0);

    // 4. Stale mode_id must be ignored by handleBoardInput
    await app.handleBoardInput({ gesture: "boot_short", event_id: 3, mode_id: 999999 });
    expect(executedPresets).toBe(0);

    // 5. Unauthenticated HTTP write to terminal input/settings MUST return 401
    const unauthStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: info.port,
          method: "POST",
          path: "/api/terminal/input",
          headers: { Host: `127.0.0.1:${info.port}`, "Content-Type": "application/json" },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.write(JSON.stringify({ data: "echo hacked\r" }));
      req.end();
    });
    expect(unauthStatus).toBe(401);
  });

  it("spawns real managed pwsh PTY, executes opt-in preset safely, and cleans up process on stop", async () => {
    const cmd = resolveTerminalCommand("pwsh");
    expect(cmd.file.length).toBeGreaterThan(0);

    const mgr = new ManagedTerminalManager({
      profile: "pwsh",
      fontSize: "medium",
      bootPresetEnabled: true,
      activePresetId: "preset-echo",
      presets: [{ id: "preset-echo", label: "Echo Marker", sequence: "echo RLCD_PRESET_FIRED_OK\r" }],
    });
    cleanups.push(() => mgr.dispose());

    const st = mgr.start();
    expect(st.running).toBe(true);
    expect(st.pid).toBeGreaterThan(0);
    const pid = st.pid!;

    // Wait briefly for prompt, then fire opt-in preset once + replay same eventId
    await new Promise((r) => setTimeout(r, 800));
    const fired = mgr.handleBoardBootShort({ linkId: "live-1", eventId: 10 });
    expect(fired.action).toBe("preset");
    const dup = mgr.handleBoardBootShort({ linkId: "live-1", eventId: 10 });
    expect(dup.action).toBe("ignored_duplicate");

    // Wait up to 4s for marker to appear in parsed xterm buffer
    let found = false;
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (mgr.getVisibleTextLines().some((l) => l.includes("RLCD_PRESET_FIRED_OK"))) {
        found = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    expect(found).toBe(true);

    // Stop cleanly terminates ONLY our managed PTY
    mgr.stop();
    expect(mgr.getStatus().running).toBe(false);
    await new Promise((r) => setTimeout(r, 250));
    let stillAlive = false;
    try {
      process.kill(pid, 0);
      stillAlive = true;
    } catch {
      stillAlive = false;
    }
    expect(stillAlive).toBe(false);
  }, 15_000);
});
