import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CompanionApp } from "../src/companion-app.js";
import {
  CustomBalanceManager,
  evaluateJsonPath,
} from "../src/collectors/balances/jsonpath-balance.js";
import { MossMcpUsageCollector } from "../src/collectors/balances/moss-mcp.js";
import {
  CursorCollector,
  OpenCodeCollector,
  WindsurfCollector,
} from "../src/collectors/harnesses/extended-harnesses.js";
import { MemorySecretStore, listRunningProcesses } from "../src/collectors/win32-native.js";
import {
  PBT_APMRESUMEAUTOMATIC,
  PBT_APMSUSPEND,
  TRAY_CMD_MUTE,
  TRAY_CMD_OPEN,
  TRAY_CMD_RESTART,
  WM_COMMAND,
  WM_POWERBROADCAST,
} from "../src/lifecycle/windows-lifecycle.js";
import {
  WindowsAutoStartManager,
  WindowsSingleInstanceLock,
} from "../src/lifecycle/windows-native-polish.js";
import { renderQuotasPage } from "../src/renderer/pages.js";
import { LocalWebServer } from "../src/web/server.js";

function httpReq(
  port: number,
  method: string,
  urlPath: string,
  opts: { headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method,
        headers: { Host: `127.0.0.1:${port}`, ...(opts.headers ?? {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("M4 Extended Collectors, Persistent Web Auth & Windows Native Polish (Pure USB)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("1. Collects OpenCode/Cursor/Windsurf, enforces JSONPath balance origin security & isolation, and separates MOSS MCP from voice", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-m4-harnesses-"));
    cleanups.push(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

    const fakeAppData = path.join(tmpHome, "AppData", "Roaming");
    const fakeLocalAppData = path.join(tmpHome, "AppData", "Local");
    fs.mkdirSync(fakeAppData, { recursive: true });
    fs.mkdirSync(fakeLocalAppData, { recursive: true });

    // OpenCode: not installed -> installed & active
    let fakeProcs: Array<{ pid: number; ppid: number; exeName: string }> = [];
    const oc = new OpenCodeCollector({
      homeDir: tmpHome,
      appDataDir: fakeAppData,
      localAppDataDir: fakeLocalAppData,
      binaryPathOverride: null,
      listProcesses: () => fakeProcs,
    });
    expect((await oc.pollNow()).status).toBe("not_installed");
    fs.mkdirSync(path.join(tmpHome, ".opencode"), { recursive: true });
    fakeProcs = [{ pid: 1001, ppid: 1, exeName: "opencode.exe" }];
    expect((await oc.pollNow()).status).toBe("active");

    // Cursor & Windsurf
    fs.mkdirSync(path.join(tmpHome, ".cursor"), { recursive: true });
    const cur = new CursorCollector({
      homeDir: tmpHome,
      appDataDir: fakeAppData,
      localAppDataDir: fakeLocalAppData,
      binaryPathOverride: null,
      listProcesses: () => fakeProcs,
    });
    expect((await cur.pollNow()).status).toBe("login_required");
    fakeProcs = [{ pid: 1002, ppid: 1, exeName: "cursor.exe" }];
    expect((await cur.pollNow()).status).toBe("active");

    fs.mkdirSync(path.join(tmpHome, ".codeium", "windsurf"), { recursive: true });
    const ws = new WindsurfCollector({
      homeDir: tmpHome,
      appDataDir: fakeAppData,
      localAppDataDir: fakeLocalAppData,
      binaryPathOverride: null,
      listProcesses: () => fakeProcs,
    });
    fakeProcs = [{ pid: 1003, ppid: 1, exeName: "windsurf.exe" }];
    expect((await ws.pollNow()).status).toBe("active");

    // Safe JSONPath evaluation (zero eval)
    const sample = {
      data: {
        wallets: [
          { currency: "USD", balance: "12.50" },
          { currency: "CNY", balance: "88.40" },
        ],
      },
    };
    expect(evaluateJsonPath(sample, "$.data.wallets[?(@.currency=='CNY')].balance")).toBe("88.40");
    expect(evaluateJsonPath(sample, "$.data.wallets[0].balance")).toBe("12.50");
    expect(evaluateJsonPath(sample, "$.data.constructor")).toBeUndefined();
    expect(evaluateJsonPath(sample, "$.data.__proto__")).toBeUndefined();

    // Local mock balance & MCP servers
    let receivedBalanceAuth = "";
    let receivedMcpAuth = "";
    const apiSrv = http.createServer((req, res) => {
      if (req.url === "/ok-balance") {
        receivedBalanceAuth = String(req.headers.authorization ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(sample));
        return;
      }
      if (req.url === "/fail-balance") {
        res.writeHead(500);
        res.end("boom");
        return;
      }
      if (req.url === "/mcp") {
        receivedMcpAuth = String(req.headers.authorization ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [{ type: "text", text: JSON.stringify({ balance: "42.10", currency: "CNY" }) }],
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => apiSrv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => apiSrv.close(() => r())));
    const apiPort = (apiSrv.address() as { port: number }).port;

    const secrets = new MemorySecretStore();
    const cbMgr = new CustomBalanceManager({ secretStore: secrets });

    // Reject insecure remote HTTP
    expect(
      cbMgr.upsertAdapter({
        id: "evil",
        name: "Evil",
        enabled: true,
        url: "http://example.com/balance",
        method: "GET",
        authHeaderName: "Authorization",
        authPrefix: "Bearer ",
        valueJsonPath: "$.balance",
      }).ok,
    ).toBe(false);

    expect(
      cbMgr.upsertAdapter(
        {
          id: "good-api",
          name: "MyWallet",
          enabled: true,
          url: `http://127.0.0.1:${apiPort}/ok-balance`,
          method: "GET",
          authHeaderName: "Authorization",
          authPrefix: "Bearer ",
          valueJsonPath: "$.data.wallets[?(@.currency=='CNY')].balance",
          fixedCurrency: "CNY",
        },
        "sk-origin-bound-123",
      ).ok,
    ).toBe(true);

    expect(
      cbMgr.upsertAdapter(
        {
          id: "broken-api",
          name: "Broken",
          enabled: true,
          url: `http://127.0.0.1:${apiPort}/fail-balance`,
          method: "GET",
          authHeaderName: "Authorization",
          authPrefix: "Bearer ",
          valueJsonPath: "$.balance",
        },
        "sk-broken-key",
      ).ok,
    ).toBe(true);

    await cbMgr.pollAll();
    const snaps = cbMgr.getSnapshots();
    expect(receivedBalanceAuth).toBe("Bearer sk-origin-bound-123");
    expect(snaps.find((s) => s.id === "good-api")?.value).toBe("88.40");
    expect(snaps.find((s) => s.id === "broken-api")?.status).toBe("unavailable");

    // MOSS MCP independent auth: NOT affected by moss-api-key!
    secrets.set("moss-api-key", "sk-voice-only-key");
    const mcp = new MossMcpUsageCollector({
      secretStore: secrets,
      endpointUrl: `http://127.0.0.1:${apiPort}/mcp`,
    });
    expect(mcp.isAuthorized()).toBe(false);
    expect((await mcp.pollNow()).status).toBe("not_authorized");

    expect(mcp.setAuthorization("mcp-oauth-token-777", `http://127.0.0.1:${apiPort}/mcp`).ok).toBe(true);
    const mcpSnap = await mcp.pollNow();
    expect(receivedMcpAuth).toBe("Bearer mcp-oauth-token-777");
    expect(mcpSnap.status).toBe("ok");
    expect(mcpSnap.summaryText).toContain("42.10");

    // Verify Page 2 renders cleanly with all 8 harnesses + custom balance + MOSS MCP
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-m4-p2-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const app = new CompanionApp({
      dataDir: tmpDir,
      autoConnectBound: false,
      enableCollectors: false,
      enableLifecycle: false,
      secretStore: secrets,
    });
    cleanups.push(() => app.shutdown());
    const qSnap = app.collectors.getQuotasSnapshot();
    expect(Object.keys(qSnap.harnesses).length).toBe(8);
    expect(renderQuotasPage(qSnap, "ascii", true, "USB").fb.length).toBe(15000);
    expect(renderQuotasPage(qSnap, "card", true, "USB").fb.length).toBe(15000);
  });

  it("2. Verifies persistent HMAC session cookie across server restarts, removed Wi-Fi routes, Windows native polish & 0 forbidden child processes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-m4-win-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    // 1. Single instance mutex
    const uniqueMutex = `Local\\RlcdDeckTestMutex_${process.pid}_${Date.now()}`;
    const lock1 = new WindowsSingleInstanceLock(uniqueMutex);
    const lock2 = new WindowsSingleInstanceLock(uniqueMutex);
    expect(lock1.acquire()).toEqual({ acquired: true, alreadyRunning: false });
    expect(lock2.acquire()).toEqual({ acquired: false, alreadyRunning: true });
    lock1.release();
    expect(lock2.acquire()).toEqual({ acquired: true, alreadyRunning: false });
    lock2.release();

    // 2. Isolated HKCU silent autostart registry + hidden .vbs launcher
    const autoStart = new WindowsAutoStartManager({
      dataDir: tmpDir,
      entryScriptPath: path.join(tmpDir, "dist", "index.js"),
      registrySubKey: `Software\\RlcdDeckTest_${process.pid}_${Date.now()}`,
      valueName: "TestAutoStart",
    });
    expect(autoStart.getStatus().enabled).toBe(false);
    const en = autoStart.setEnabled(true);
    expect(en.enabled).toBe(true);
    expect(en.command).toContain("wscript.exe //B //NoLogo");
    expect(fs.existsSync(en.launcherPath)).toBe(true);
    expect(autoStart.setEnabled(false).enabled).toBe(false);

    // 3. Persistent session cookie survives server restart with shared secretStore!
    const sharedSecrets = new MemorySecretStore();
    const app1 = new CompanionApp({
      dataDir: tmpDir,
      autoConnectBound: false,
      enableCollectors: false,
      enableLifecycle: true,
      enableTray: true,
      installConsoleSignals: false,
      secretStore: sharedSecrets,
    });
    const web1 = new LocalWebServer(app1, "boot-tok-1");
    const info1 = await web1.listen(0);

    const ex = await httpReq(info1.port, "POST", "/api/auth/exchange", {
      headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${info1.port}` },
      body: JSON.stringify({ token: "boot-tok-1" }),
    });
    expect(ex.status).toBe(200);
    const cookie = (ex.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
    expect(String(ex.headers["set-cookie"]?.[0] ?? "")).toContain("Max-Age=");

    // Removed Wi-Fi routes return 404
    const wifiRemoved = await httpReq(info1.port, "GET", "/api/wifi/discover", { headers: { Cookie: cookie } });
    expect(wifiRemoved.status).toBe(404);

    // Tray mute toggle + sleep/resume lifecycle
    await new Promise((r) => setTimeout(r, 250));
    expect(app1.lifecycle.isTrayActive()).toBe(true);
    // The desktop launcher and the tray menu address the same native window.
    // Only index.ts relaunches a process; the app emits a request and stays alive
    // so an active session can decline the restart.
    const actions: string[] = [];
    app1.once("open_console_requested", () => actions.push("open"));
    app1.once("restart_requested", () => actions.push("restart"));
    const requested = new Promise<void>((resolve) => app1.once("restart_requested", () => resolve()));
    expect(app1.lifecycle.sendWindowMessage(WM_COMMAND, TRAY_CMD_OPEN).sent).toBe(true);
    expect(app1.lifecycle.sendWindowMessage(WM_COMMAND, TRAY_CMD_RESTART).sent).toBe(true);
    await requested;
    expect(actions).toEqual(["open", "restart"]);
    expect(app1.voice.getStatus().muted).toBe(false);
    app1.lifecycle.sendWindowMessage(WM_COMMAND, TRAY_CMD_MUTE, 0);
    await new Promise((r) => setTimeout(r, 150));
    expect(app1.voice.getStatus().muted).toBe(true);

    app1.lifecycle.sendWindowMessage(WM_POWERBROADCAST, PBT_APMSUSPEND, 0);
    await new Promise((r) => setTimeout(r, 120));
    expect(app1.getSnapshot().monitoring.lifecyclePaused).toBe(true);
    app1.lifecycle.sendWindowMessage(WM_POWERBROADCAST, PBT_APMRESUMEAUTOMATIC, 0);
    await new Promise((r) => setTimeout(r, 120));
    expect(app1.getSnapshot().monitoring.lifecyclePaused).toBe(false);

    await web1.close();
    await app1.shutdown();

    // Restart server with brand-new bootstrap token -> previous cookie STILL works seamlessly!
    const app2 = new CompanionApp({
      dataDir: tmpDir,
      autoConnectBound: false,
      enableCollectors: false,
      enableLifecycle: false,
      secretStore: sharedSecrets,
    });
    const web2 = new LocalWebServer(app2, "boot-tok-2-different");
    const info2 = await web2.listen(0);
    cleanups.push(async () => {
      await web2.close();
      await app2.shutdown();
    });

    const sessAfterRestart = await httpReq(info2.port, "GET", "/api/session", { headers: { Cookie: cookie } });
    expect(sessAfterRestart.status).toBe(200);
    const tampered = await httpReq(info2.port, "GET", "/api/session", {
      headers: { Cookie: `${cookie}tampered` },
    });
    expect(tampered.status).toBe(401);

    // Zero forbidden child processes under this process tree
    const procs = listRunningProcesses();
    const myChildren = procs.filter((p) => p.ppid === process.pid).map((p) => p.exeName.toLowerCase());
    expect(myChildren).not.toContain("nvidia-smi.exe");
    expect(myChildren).not.toContain("wmic.exe");
  });
});
