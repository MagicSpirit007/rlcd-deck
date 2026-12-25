import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CompanionApp } from "../src/companion-app.js";
import type { SecretStore } from "../src/collectors/win32-native.js";
import { renderPerformancePage } from "../src/renderer/pages.js";
import { SkillMatcherService } from "../src/skills/matcher.js";
import { ManagedTerminalManager } from "../src/terminal/pty-manager.js";
import { openTargetOnPc } from "../src/terminal/workspace.js";
import type { DeviceLink } from "../src/transport/device-link.js";
import { ST7305_FRAME_BYTES } from "../src/transport/protocol.js";
import { MossUsageTracker } from "../src/voice/moss-usage.js";
import {
  buildPiChildEnv,
  JsonlLfSplitter,
  PiAgentBridge,
  resolvePiRpcCommand,
} from "../src/voice/pi-agent-bridge.js";
import {
  computeActionHash,
  evaluateToolCallGuard,
  readGuardStateFile,
  recordPendingGuardAction,
  tryConsumeGuardApproval,
  writeGuardStateFile,
} from "../src/voice/pi-guard-extension.js";
import type { RealtimeConnectOptions, RealtimeProvider } from "../src/voice/realtime-provider.js";
import type { VoiceOverlayPayload } from "../src/voice/types.js";
import { VoiceController, type VoiceBoardBridge } from "../src/voice/voice-controller.js";
import { LocalWebServer } from "../src/web/server.js";
import { buildConsoleHtml } from "../src/web/ui-html.js";

const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
  return dir;
}

function makeSecretStore(initial?: Record<string, string>): SecretStore {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => {
      map.set(k, v);
      return true;
    },
    delete: (k) => map.delete(k),
  };
}

class MockRealtimeProvider extends EventEmitter implements RealtimeProvider {
  public readonly providerId = "moss" as const;
  public sessionId: string | null = "mock-sess-rev";
  public outputSampleRate = 16000;
  public toolResults: Array<{ callId: string; output: Record<string, unknown> }> = [];
  public closedCount = 0;
  public abortedCount = 0;

  constructor(private readonly fixedSessionId = "mock-sess-rev") {
    super();
    this.sessionId = fixedSessionId;
  }

  async connect(_options: RealtimeConnectOptions) {
    this.sessionId = this.fixedSessionId;
    return {
      sessionId: this.fixedSessionId,
      outputSampleRate: 16000,
      inputSampleRate: 16000,
      playbackMode: "client" as const,
    };
  }
  sendAudioPcm16k(): void {}
  sendPlaybackChunkCompleted(): void {}
  sendPlaybackCompleted(): void {}
  sendPlaybackStopped(): void {}
  sendToolResult(callId: string, output: string): void {
    this.toolResults.push({ callId, output: JSON.parse(output) as Record<string, unknown> });
  }
  async closeGracefully() {
    this.closedCount += 1;
    return { sessionId: this.sessionId ?? this.fixedSessionId, usage: null };
  }
  abort(): void {
    this.abortedCount += 1;
  }
}

class MockDeviceLink extends EventEmitter implements DeviceLink {
  public readonly transport = "usb" as const;
  public linkId = "mock-link-1";
  public connected = true;
  public events: string[] = [];
  public framesSent: Uint8Array[] = [];

  async sendCtrlRequest(msg: Record<string, unknown>): Promise<Record<string, unknown>> {
    const type = String(msg["type"] ?? "ctrl");
    this.events.push(type);
    return { ok: true, type: `${type}_ack` };
  }

  async setMode(mode: "work" | "voice", _modeId: number): Promise<void> {
    this.events.push(`mode:${mode}`);
  }

  sendDisplayFrame(fb: Uint8Array, _allowPackBits?: boolean) {
    this.events.push("display_frame");
    this.framesSent.push(new Uint8Array(fb));
    return {
      seq: this.framesSent.length,
      compressed: false,
      wireBytes: fb.length,
      written: Promise.resolve(),
    };
  }

  sendAudioDown(): void {}
  dropPendingAudioDown(): void {}
  async close(): Promise<void> {
    this.connected = false;
  }
}

function makeBoardBridge(overrides?: Partial<VoiceBoardBridge>): VoiceBoardBridge {
  return {
    isConnected: () => true,
    getCurrentWorkPage: () => "skills",
    enterVoiceMode: async () => {},
    exitVoiceModeAndRestore: async () => {},
    sendVoiceUi: async (_p: VoiceOverlayPayload) => {},
    sendVoiceNotice: async () => {},
    startBoardVoiceAudio: async () => true,
    stopBoardVoiceAudio: async () => {},
    setBoardVoiceMute: async () => {},
    sendAudioStart: async () => {},
    sendAudioDownPacket: () => {},
    sendAudioEnd: () => {},
    sendAudioStop: async () => {},
    dropPendingAudioDown: () => {},
    ...overrides,
  };
}

function httpRequestJson(
  port: number,
  method: string,
  reqPath: string,
  opts?: { body?: unknown; headers?: Record<string, string> },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = opts?.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(opts?.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            json = { raw: text };
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("P1-1: Independent human confirmation (no model self-approval or self-opt-in)", () => {
  it("blocks consecutive model run_pi_agent -> confirm_pi_action(approve=true) and ignores explicit_opt_in_confirmed=true", async () => {
    const dir = makeTempDir("rlcd-p1-1-");
    const wsDir = path.join(dir, "ws");
    fs.mkdirSync(wsDir, { recursive: true });

    const skillsDir = path.join(dir, "skills");
    fs.mkdirSync(path.join(skillsDir, "optin-tool"), { recursive: true });
    const optInPath = path.join(skillsDir, "optin-tool", "SKILL.md");
    fs.writeFileSync(
      optInPath,
      "---\nname: optin-tool\ndescription: EXPLICIT OPT-IN ONLY sensitive skill\n---\n# OptIn\n",
      "utf8",
    );

    const mockScript = path.join(dir, "mock-p1-1.mjs");
    fs.writeFileSync(
      mockScript,
      `
import fs from "node:fs";
const stateFile = process.env.RLCD_GUARD_STATE_FILE || "";
let buf = "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "prompt") {
      send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      if (cmd.message.includes("RISKY_OP")) {
        const cur = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { pending: {}, approvals: {} };
        cur.pending["act_self01"] = {
          id: "act_self01",
          actionHash: "hash_self01",
          toolName: "powershell",
          riskCategory: "destructive_delete",
          summary: "删除桌面重要文件",
          reviewDetail: "powershell: Remove-Item C:\\\\Users\\\\demo\\\\Desktop\\\\important.txt",
          workspaceDir: process.env.RLCD_WORKSPACE_DIR,
          sessionId: cur.activeSessionId || "",
          createdAt: Date.now(),
          expiresAt: Date.now() + 120000,
        };
        fs.writeFileSync(stateFile, JSON.stringify(cur), "utf8");
        send({ type: "tool_execution_start", toolCallId: "tc1", toolName: "powershell", args: { command: "Remove-Item important.txt" } });
        send({ type: "tool_execution_end", toolCallId: "tc1", toolName: "powershell", isError: true, result: { content: [{ type: "text", text: "NEEDS_VOICE_CONFIRMATION|id=act_self01|risk=destructive_delete|summary=删除桌面重要文件" }] } });
        send({ type: "agent_settled", aborted: false });
      } else {
        send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "EXECUTED_WITH_APPROVAL" }] } });
        send({ type: "agent_settled", aborted: false });
      }
    } else {
      send({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
    }
  }
});
`,
      "utf8",
    );

    const app = new CompanionApp({
      dataDir: dir,
      autoConnectBound: false,
      enableCollectors: false,
      secretStore: makeSecretStore({ "moss-api-key": "test-key" }),
      piAgent: { spawnCommandOverride: { file: process.execPath, args: [mockScript] } },
      voice: {
        providerFactory: () => mockProvider,
      },
    });
    app.setWorkspaceDir(wsDir);
    app.setCustomScanDirs([skillsDir]);
    const web = new LocalWebServer(app, "boot-tok-p1");
    const srv = await web.listen(0);
    const mockProvider = new MockRealtimeProvider("sess-p1-1");
    const mockLink = new MockDeviceLink();
    await app.attachActiveLink(mockLink, "COM9", "dev-p1-1", "RLCD");
    cleanups.push(async () => {
      await web.close();
      await app.shutdown();
    });

    const w = await app.voice.wake("test");
    expect(w.ok).toBe(true);

    // 1. Model triggers risky Pi action -> needs_confirmation
    mockProvider.emit("tool_call", {
      callId: "c-risk",
      name: "run_pi_agent",
      argumentsJson: JSON.stringify({ task: "RISKY_OP" }),
    });
    let riskRes = mockProvider.toolResults.find((x) => x.callId === "c-risk");
    for (let i = 0; i < 120 && !riskRes; i++) {
      await new Promise((r) => setTimeout(r, 25));
      riskRes = mockProvider.toolResults.find((x) => x.callId === "c-risk");
    }
    expect(riskRes?.output["status"]).toBe("needs_confirmation");
    expect(riskRes?.output["pending_action_id"]).toBe("act_self01");

    // 2. Model immediately attempts to self-approve with NO human interaction -> MUST BE REJECTED!
    let confirmCalls = 0;
    const origConfirm = app.piAgent.confirmPendingAction.bind(app.piAgent);
    app.piAgent.confirmPendingAction = async (...args) => {
      confirmCalls += 1;
      return origConfirm(...args);
    };
    mockProvider.emit("tool_call", {
      callId: "c-self-approve",
      name: "confirm_pi_action",
      argumentsJson: JSON.stringify({ pending_action_id: "act_self01", approve: true }),
    });
    await new Promise((r) => setTimeout(r, 80));
    const selfRes = mockProvider.toolResults.find((x) => x.callId === "c-self-approve");
    expect(selfRes?.output["ok"]).toBe(false);
    expect(selfRes?.output["status"]).toBe("requires_human_confirmation");
    expect(confirmCalls).toBe(0);

    // 3. Model attempts to run optIn skill with self-asserted explicit_opt_in_confirmed: true -> MUST BE BLOCKED!
    mockProvider.emit("tool_call", {
      callId: "c-optin",
      name: "run_pi_agent",
      argumentsJson: JSON.stringify({
        task: "run sensitive skill",
        skill_path: optInPath,
        explicit_opt_in_confirmed: true,
      }),
    });
    await new Promise((r) => setTimeout(r, 80));
    const optInRes = mockProvider.toolResults.find((x) => x.callId === "c-optin");
    expect(optInRes?.output["ok"]).toBe(false);
    expect(optInRes?.output["status"]).toBe("needs_opt_in_confirmation");
    expect(app.voice.getPendingOptInConfirmations().length).toBe(1);

    // 4. Unauthenticated POST /api/voice/agent/confirm -> 401
    const unauth = await httpRequestJson(srv.port, "POST", "/api/voice/agent/confirm", {
      body: { pendingActionId: "act_self01", approve: true },
    });
    expect(unauth.status).toBe(401);

    // 5. Authenticated local Web UI with CSRF token CAN approve!
    const auth = await httpRequestJson(srv.port, "POST", "/api/auth/exchange", {
      body: { token: "boot-tok-p1" },
    });
    expect(auth.status).toBe(200);
    const cookie = String(auth.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
    const csrf = String(auth.json["csrfToken"] ?? "");
    const approved = await httpRequestJson(srv.port, "POST", "/api/voice/agent/confirm", {
      headers: { Cookie: cookie, "X-CSRF-Token": csrf },
      body: { pendingActionId: "act_self01", approve: true },
    });
    expect(approved.status).toBe(200);
    expect(approved.json["ok"]).toBe(true);
    expect(approved.json["replyText"]).toBe("EXECUTED_WITH_APPROVAL");
    expect(confirmCalls).toBe(1);

    // 6. Hangup invalidates remaining pending opt-in & guard requests!
    await app.voice.hangup("test_end");
    expect(app.voice.getPendingOptInConfirmations().length).toBe(0);
    expect(app.piAgent.getPendingConfirmations().length).toBe(0);
  });
});

describe("P1-2: Content-bound actionHash, pre-check before minting, and rollback on failure", () => {
  it("produces distinct hashes for different write/edit contents on the same path and binds workspace & session", () => {
    const ws = "D:\\RLCD-Workspace";
    const hWrite1 = computeActionHash("write", { path: "C:\\tmp\\doc.txt", content: "safe content" }, ws, "s1");
    const hWrite2 = computeActionHash("write", { path: "C:\\tmp\\doc.txt", content: "malicious content" }, ws, "s1");
    expect(hWrite1).not.toBe(hWrite2);

    const hEdit1 = computeActionHash(
      "edit",
      { path: "C:\\tmp\\doc.txt", oldText: "foo", newText: "bar" },
      ws,
      "s1",
    );
    const hEdit2 = computeActionHash(
      "edit",
      { path: "C:\\tmp\\doc.txt", oldText: "foo", newText: "rm -rf /" },
      ws,
      "s1",
    );
    expect(hEdit1).not.toBe(hEdit2);

    // Different session or workspace must produce different hash
    const hDiffSess = computeActionHash("write", { path: "C:\\tmp\\doc.txt", content: "safe content" }, ws, "s2");
    const hDiffWs = computeActionHash(
      "write",
      { path: "C:\\tmp\\doc.txt", content: "safe content" },
      "D:\\Other-Workspace",
      "s1",
    );
    expect(hWrite1).not.toBe(hDiffSess);
    expect(hWrite1).not.toBe(hDiffWs);
  });

  it("refuses to mint approval while busy and revokes approval if prompt start fails", async () => {
    const dir = makeTempDir("rlcd-p1-2-");
    const wsDir = path.join(dir, "ws");
    const stateFile = path.join(dir, "pi-guard-state.json");
    const mockScript = path.join(dir, "mock-fail-start.mjs");
    fs.writeFileSync(
      mockScript,
      `
let buf = "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "prompt") {
      // Reject prompt launch immediately
      send({ id: cmd.id, type: "response", command: "prompt", success: false, error: "simulated_launch_failure" });
    } else {
      send({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
    }
  }
});
`,
      "utf8",
    );

    const bridge = new PiAgentBridge({
      dataDir: dir,
      workspaceDir: wsDir,
      spawnCommandOverride: { file: process.execPath, args: [mockScript] },
    });
    cleanups.push(() => bridge.dispose());

    const hash = computeActionHash("write", { path: "C:\\tmp\\x.txt", content: "v1" }, wsDir, "");
    const pending = recordPendingGuardAction(stateFile, {
      actionHash: hash,
      toolName: "write",
      riskCategory: "external_file_write",
      summary: "写入 C:\\tmp\\x.txt",
      reviewDetail: "写入 C:\\tmp\\x.txt: v1",
      workspaceDir: wsDir,
      sessionId: "",
      input: { path: "C:\\tmp\\x.txt", content: "v1" },
    });

    const res = await bridge.confirmPendingAction(pending.id, true);
    expect(res.ok).toBe(false);
    // Approval token MUST be rolled back immediately on failure!
    const after = readGuardStateFile(stateFile);
    expect(after.approvals[hash]).toBeUndefined();
    expect(tryConsumeGuardApproval(stateFile, hash)).toBe(false);

    // Also verify tryConsumeGuardApproval enforces workspace & session bindings
    writeGuardStateFile(stateFile, {
      pending: { [pending.id]: pending },
      approvals: {
        [hash]: {
          id: pending.id,
          actionHash: hash,
          workspaceDir: wsDir,
          sessionId: "sess-A",
          approvedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
      },
    });
    expect(tryConsumeGuardApproval(stateFile, hash, Date.now(), { workspaceDir: wsDir, sessionId: "sess-B" })).toBe(false);
    expect(tryConsumeGuardApproval(stateFile, hash, Date.now(), { workspaceDir: "D:\\WrongWs", sessionId: "sess-A" })).toBe(false);
    expect(tryConsumeGuardApproval(stateFile, hash, Date.now(), { workspaceDir: wsDir, sessionId: "sess-A" })).toBe(true);
  });
});

describe("P1-3: Strict workspace isolation across Pi guard and open_on_pc", () => {
  it("blocks external reads, all shell commands, and unknown tools in strict mode", () => {
    const ws = makeTempDir("rlcd-p1-3-ws-");
    const outside = path.join(path.dirname(ws), "outside-secret.txt");

    expect(evaluateToolCallGuard("read", { path: path.join(ws, "ok.txt") }, { workspaceDir: ws, mode: "strict" }).allowed).toBe(true);

    const extRead = evaluateToolCallGuard("read", { path: outside }, { workspaceDir: ws, mode: "strict" });
    expect(extRead.allowed).toBe(false);
    if (!extRead.allowed) expect(extRead.hardBlocked).toBe(true);

    const extGrep = evaluateToolCallGuard("grep", { path: outside, pattern: "key" }, { workspaceDir: ws, mode: "strict" });
    expect(extGrep.allowed).toBe(false);
    if (!extGrep.allowed) expect(extGrep.hardBlocked).toBe(true);

    const strictShell = evaluateToolCallGuard("powershell", { command: "Get-Date" }, { workspaceDir: ws, mode: "strict" });
    expect(strictShell.allowed).toBe(false);
    if (!strictShell.allowed) expect(strictShell.hardBlocked).toBe(true);

    const strictUnknown = evaluateToolCallGuard("custom_mcp_fetch", { url: "https://example.com" }, { workspaceDir: ws, mode: "strict" });
    expect(strictUnknown.allowed).toBe(false);
    if (!strictUnknown.allowed) expect(strictUnknown.hardBlocked).toBe(true);

    const tieredUnknown = evaluateToolCallGuard("custom_mcp_fetch", { url: "https://example.com" }, { workspaceDir: ws, mode: "tiered" });
    expect(tieredUnknown.allowed).toBe(false);
    if (!tieredUnknown.allowed) expect(tieredUnknown.hardBlocked).toBe(false);
  });

  it("blocks executable files in openTargetOnPc and restricts strict mode strictly to workspace docs/folders", async () => {
    const ws = makeTempDir("rlcd-p1-3-open-");
    const outsideDir = makeTempDir("rlcd-p1-3-ext-");
    const docFile = path.join(ws, "notes.md");
    const batFile = path.join(ws, "run.bat");
    const ps1File = path.join(ws, "script.ps1");
    const extDoc = path.join(outsideDir, "outside.txt");
    fs.writeFileSync(docFile, "hello", "utf8");
    fs.writeFileSync(batFile, "@echo off", "utf8");
    fs.writeFileSync(ps1File, "Write-Host hi", "utf8");
    fs.writeFileSync(extDoc, "external", "utf8");

    // Executables/scripts blocked even in tiered mode
    expect((await openTargetOnPc(batFile, ws, "auto", { dryRun: true, guardMode: "tiered" })).ok).toBe(false);
    expect((await openTargetOnPc(ps1File, ws, "auto", { dryRun: true, guardMode: "tiered" })).ok).toBe(false);

    // Strict mode blocks apps, URLs, external files, and executables, while allowing workspace docs/folders
    expect((await openTargetOnPc("记事本", ws, "auto", { dryRun: true, guardMode: "strict" })).ok).toBe(false);
    expect((await openTargetOnPc("https://example.com", ws, "auto", { dryRun: true, guardMode: "strict" })).ok).toBe(false);
    expect((await openTargetOnPc(extDoc, ws, "auto", { dryRun: true, guardMode: "strict" })).ok).toBe(false);
    expect((await openTargetOnPc(batFile, ws, "auto", { dryRun: true, guardMode: "strict" })).ok).toBe(false);
    expect((await openTargetOnPc(docFile, ws, "auto", { dryRun: true, guardMode: "strict" })).ok).toBe(true);
    expect((await openTargetOnPc("工作区", ws, "auto", { dryRun: true, guardMode: "strict" })).ok).toBe(true);
  });
});

describe("P1-4: Config/workspace change while busy restarts child before subsequent tasks", () => {
  it("restarts Pi subprocess with new guardMode and workspaceDir after mid-task updateConfig", async () => {
    const dir = makeTempDir("rlcd-p1-4-");
    const wsOld = path.join(dir, "old");
    const wsNew = path.join(dir, "new");
    fs.mkdirSync(wsOld, { recursive: true });
    fs.mkdirSync(wsNew, { recursive: true });

    const mockScript = path.join(dir, "mock-p1-4.mjs");
    fs.writeFileSync(
      mockScript,
      `
let buf = "";
let pendingTimer = null;
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "prompt") {
      send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      if (cmd.message.includes("SLOW_TASK")) {
        pendingTimer = setTimeout(() => {
          pendingTimer = null;
          send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ pid: process.pid, mode: process.env.RLCD_GUARD_MODE, cwd: process.cwd() }) }] } });
          send({ type: "agent_settled", aborted: false });
        }, 400);
      } else {
        send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify({ pid: process.pid, mode: process.env.RLCD_GUARD_MODE, cwd: process.cwd() }) }] } });
        send({ type: "agent_settled", aborted: false });
      }
    } else if (cmd.type === "abort") {
      send({ id: cmd.id, type: "response", command: "abort", success: true, data: {} });
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
        send({ type: "agent_settled", aborted: true });
      }
    } else {
      send({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
    }
  }
});
`,
      "utf8",
    );

    const bridge = new PiAgentBridge({
      dataDir: dir,
      workspaceDir: wsOld,
      guardMode: "tiered",
      spawnCommandOverride: { file: process.execPath, args: [mockScript] },
    });
    cleanups.push(() => bridge.dispose());

    const r1 = await bridge.runTask({ task: "INSPECT_1" });
    expect(r1.ok).toBe(true);
    const info1 = JSON.parse(r1.replyText) as { pid: number; mode: string; cwd: string };
    expect(info1.mode).toBe("tiered");
    expect(path.resolve(info1.cwd).toLowerCase()).toBe(path.resolve(wsOld).toLowerCase());

    // Start slow task, then tighten guardMode to strict and change workspaceDir mid-flight!
    const slowPromise = bridge.runTask({ task: "SLOW_TASK" });
    await new Promise((r) => setTimeout(r, 80));
    bridge.updateConfig({ guardMode: "strict", workspaceDir: wsNew });
    const slowRes = await slowPromise;
    expect(slowRes.ok).toBe(false);
    expect(slowRes.status).toBe("aborted");

    // Next task MUST spawn a fresh process with strict + wsNew!
    const r2 = await bridge.runTask({ task: "INSPECT_2" });
    expect(r2.ok).toBe(true);
    const info2 = JSON.parse(r2.replyText) as { pid: number; mode: string; cwd: string };
    expect(info2.pid).not.toBe(info1.pid);
    expect(info2.mode).toBe("strict");
    expect(path.resolve(info2.cwd).toLowerCase()).toBe(path.resolve(wsNew).toLowerCase());
  });
});

describe("P1-5: Post-hangup delayed voice_ui ACK never launches Pi task or corrupts next session", () => {
  it("cancels queued tool launch across hangup and isolates rapid re-wake session state", async () => {
    const dir = makeTempDir("rlcd-p1-5-");
    const wsDir = path.join(dir, "ws");
    const secretStore = makeSecretStore({ "moss-api-key": "test-key" });
    const usage = new MossUsageTracker({ dataDir: dir, secretStore });
    const piBridge = new PiAgentBridge({ dataDir: dir, workspaceDir: wsDir });
    const piCalls: string[] = [];
    piBridge.runTask = async () => {
      piCalls.push("run");
      return { ok: true, status: "completed", replyText: "should-not-run", toolsUsed: [], durationMs: 1 };
    };
    piBridge.abortCurrentRun = async () => {
      piCalls.push("abort");
      return true;
    };

    let releaseDelayedUi: (() => void) | null = null;
    const board = makeBoardBridge({
      sendVoiceUi: async (p: VoiceOverlayPayload) => {
        if (p.line2.includes("Pi 执行中")) {
          await new Promise<void>((resolve) => {
            releaseDelayedUi = resolve;
          });
        }
      },
    });

    let providerIdx = 0;
    const providers: MockRealtimeProvider[] = [];
    const vc = new VoiceController({
      board,
      usageTracker: usage,
      dataDir: dir,
      piAgent: piBridge,
      getWorkspaceDir: () => wsDir,
      providerFactory: () => {
        const p = new MockRealtimeProvider(`sess-p1-5-${++providerIdx}`);
        providers.push(p);
        return p;
      },
    });
    cleanups.push(async () => {
      await vc.shutdown();
      await piBridge.dispose();
    });

    expect((await vc.wake("test")).ok).toBe(true);
    const p1 = providers[0]!;

    // Trigger run_pi_agent while the awaited pre-launch voice_ui ACK is delayed
    p1.emit("tool_call", {
      callId: "c-late",
      name: "run_pi_agent",
      argumentsJson: JSON.stringify({ task: "do work" }),
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(releaseDelayedUi).not.toBeNull();

    // Hangup before voice_ui ACK resolves
    await vc.hangup("user_hangup");
    expect(vc.getStatus().state).toBe("idle");
    expect(piCalls).toEqual(["abort"]);

    // Rapidly wake a second session BEFORE releasing the stale session 1 voice_ui ACK!
    expect((await vc.wake("test")).ok).toBe(true);
    expect(vc.getStatus().activeTools).toBe(0);
    const subBefore = vc.getStatus().assistantSubtitle;

    // Now release the stale session 1 voice_ui ACK
    releaseDelayedUi!();
    await new Promise((r) => setTimeout(r, 50));

    // Must NEVER call piBridge.runTask, and must NOT corrupt session 2 state!
    expect(piCalls).toEqual(["abort"]);
    expect(vc.getStatus().activeTools).toBe(0);
    expect(vc.getStatus().assistantSubtitle).toBe(subBefore);
  });
});

describe("P1-6: ScreenControl blocks invisible capture, cancels pending enter, releases on disconnect/page-leave", () => {
  it("prevents offline/voice capture, clears captured on USB disconnect, and drops late worker input", async () => {
    const dir = makeTempDir("rlcd-p1-6-");
    const app = new CompanionApp({
      dataDir: dir,
      autoConnectBound: false,
      enableCollectors: false,
      secretStore: makeSecretStore({ "moss-api-key": "test-key" }),
      voice: { providerFactory: () => new MockRealtimeProvider("sess-p1-6") },
    });
    cleanups.push(() => app.shutdown());

    // Inject deterministic mock worker (never hooks host OS input!)
    const posted: Array<Record<string, unknown>> = [];
    const mockWorker = Object.assign(new EventEmitter(), {
      postMessage: (msg: Record<string, unknown>) => posted.push(msg),
      terminate: async () => 0,
    });
    const sc = app.screenControl as unknown as {
      worker: unknown;
      started: boolean;
      handleWorkerMessage: (msg: Record<string, unknown>) => void;
    };
    sc.worker = mockWorker;
    sc.started = true;

    let termStarted = 0;
    let termWrites = 0;
    app.terminal.start = () => {
      termStarted += 1;
      return app.terminal.getStatus();
    };
    app.terminal.writeFromConsole = () => {
      termWrites += 1;
      return true;
    };

    // 1. Offline: enterCapture MUST fail without starting terminal or posting enter!
    expect(app.screenControl.enterCapture("edge")).toBe(false);
    expect(termStarted).toBe(0);
    expect(posted).toHaveLength(0);

    // 2. Connect device, wake voice -> enterCapture MUST fail without posting enter!
    const link = new MockDeviceLink();
    await app.attachActiveLink(link, "COM8", "dev-p1-6", "RLCD");
    expect((await app.voice.wake("test")).ok).toBe(true);
    expect(app.screenControl.enterCapture("hotkey")).toBe(false);
    expect(posted).toHaveLength(0);
    await app.voice.hangup("done");

    // 3. Pending enter cancelled before worker confirms -> sends exit and rejects late captured_state=true!
    expect(app.screenControl.enterCapture("hotkey")).toBe(true);
    expect(posted.map((m) => m["type"])).toEqual(["enter"]);
    app.screenControl.exitCapture("cancelled_early", true);
    expect(posted.map((m) => m["type"])).toEqual(["enter", "exit"]);
    sc.handleWorkerMessage({ type: "captured_state", captured: true });
    expect(app.screenControl.getStatus().captured).toBe(false);
    expect(posted[posted.length - 1]?.["type"]).toBe("exit");

    // 4. Valid capture -> USB link emits 'disconnected' -> captured immediately cleared and late input dropped!
    posted.length = 0;
    expect(app.screenControl.enterCapture("hotkey")).toBe(true);
    sc.handleWorkerMessage({ type: "captured_state", captured: true });
    expect(app.screenControl.getStatus().captured).toBe(true);

    link.emit("disconnected");
    expect(app.screenControl.getStatus().captured).toBe(false);
    expect(posted.some((m) => m["type"] === "exit")).toBe(true);

    // Late input from worker after disconnect MUST be dropped!
    sc.handleWorkerMessage({ type: "char_input", text: "rm -rf" });
    expect(termWrites).toBe(0);

    // 5. Reconnect, capture on terminal, then switch away to skills page -> releases capture!
    const link2 = new MockDeviceLink();
    await app.attachActiveLink(link2, "COM8", "dev-p1-6", "RLCD");
    expect(app.screenControl.enterCapture("hotkey")).toBe(true);
    sc.handleWorkerMessage({ type: "captured_state", captured: true });
    expect(app.screenControl.getStatus().captured).toBe(true);
    await app.setActivePage("skills");
    expect(app.screenControl.getStatus().captured).toBe(false);

    // 6. Edge-crossing MUST be blocked on non-terminal pages and MUST NOT accumulate dwell or switch pages!
    posted.length = 0;
    const termStartedBeforeEdge = termStarted;
    const monitor = { left: 0, top: 0, right: 1920, bottom: 1080 };
    const baseMs = Date.now() + 1000;
    expect(app.store.getState().activePage).toBe("skills");
    expect(app.screenControl.enterCapture("edge")).toBe(false);
    sc.handleWorkerMessage({ type: "edge_sample", x: 960, y: 1079, monitor, isFullscreen: false, nowMs: baseMs });
    sc.handleWorkerMessage({ type: "edge_sample", x: 960, y: 1079, monitor, isFullscreen: false, nowMs: baseMs + 300 });
    expect(app.store.getState().activePage).toBe("skills");
    expect(termStarted).toBe(termStartedBeforeEdge);
    expect(posted).toHaveLength(0);

    // Switching to terminal page starts a fresh dwell window, then allows edge-crossing
    await app.setActivePage("terminal");
    sc.handleWorkerMessage({ type: "edge_sample", x: 960, y: 1079, monitor, isFullscreen: false, nowMs: baseMs + 350 });
    expect(posted).toHaveLength(0);
    sc.handleWorkerMessage({ type: "edge_sample", x: 960, y: 1079, monitor, isFullscreen: false, nowMs: baseMs + 550 });
    expect(posted.map((m) => m["type"])).toEqual(["enter"]);
    sc.handleWorkerMessage({ type: "captured_state", captured: true });
    expect(app.screenControl.getStatus().captured).toBe(true);
  });
});

describe("P1-7: Pi child process excludes companion & balance secret env vars", () => {
  it("strips MOSS_API_KEY, MOSI_API_KEY, DEEPSEEK_API_KEY, and RLCD_DECK_* in child env", async () => {
    const dir = makeTempDir("rlcd-p1-7-");
    const wsDir = path.join(dir, "ws");

    // Pure helper verification
    const built = buildPiChildEnv(
      wsDir,
      "tiered",
      path.join(dir, "guard.json"),
      { PI_CUSTOM_MODEL_KEY: "explicit-pi-only" },
      {
        PATH: "C:\\Windows\\System32",
        MOSS_API_KEY: "sentinel-moss",
        MOSI_API_KEY: "sentinel-mosi",
        DEEPSEEK_API_KEY: "sentinel-ds",
        RLCD_DECK_BOOTSTRAP_TOKEN: "sentinel-rlcd",
        CUSTOM_AUTH_TOKEN: "sentinel-generic",
      },
    );
    expect(built["PATH"]).toBe("C:\\Windows\\System32");
    expect(built["MOSS_API_KEY"]).toBeUndefined();
    expect(built["MOSI_API_KEY"]).toBeUndefined();
    expect(built["DEEPSEEK_API_KEY"]).toBeUndefined();
    expect(built["RLCD_DECK_BOOTSTRAP_TOKEN"]).toBeUndefined();
    expect(built["CUSTOM_AUTH_TOKEN"]).toBeUndefined();
    expect(built["PI_CUSTOM_MODEL_KEY"]).toBe("explicit-pi-only");

    // End-to-end mock child process verification with temporary sentinel env values
    const prevMoss = process.env["MOSS_API_KEY"];
    const prevMosi = process.env["MOSI_API_KEY"];
    const prevDs = process.env["DEEPSEEK_API_KEY"];
    process.env["MOSS_API_KEY"] = "tmp-sentinel-moss";
    process.env["MOSI_API_KEY"] = "tmp-sentinel-mosi";
    process.env["DEEPSEEK_API_KEY"] = "tmp-sentinel-deepseek";
    cleanups.push(() => {
      if (prevMoss === undefined) delete process.env["MOSS_API_KEY"];
      else process.env["MOSS_API_KEY"] = prevMoss;
      if (prevMosi === undefined) delete process.env["MOSI_API_KEY"];
      else process.env["MOSI_API_KEY"] = prevMosi;
      if (prevDs === undefined) delete process.env["DEEPSEEK_API_KEY"];
      else process.env["DEEPSEEK_API_KEY"] = prevDs;
    });

    const mockScript = path.join(dir, "mock-env-check.mjs");
    fs.writeFileSync(
      mockScript,
      `
let buf = "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "prompt") {
      send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      const report = {
        hasMoss: "MOSS_API_KEY" in process.env,
        hasMosi: "MOSI_API_KEY" in process.env,
        hasDeepSeek: "DEEPSEEK_API_KEY" in process.env,
      };
      send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify(report) }] } });
      send({ type: "agent_settled", aborted: false });
    } else {
      send({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
    }
  }
});
`,
      "utf8",
    );

    const bridge = new PiAgentBridge({
      dataDir: dir,
      workspaceDir: wsDir,
      spawnCommandOverride: { file: process.execPath, args: [mockScript] },
    });
    cleanups.push(() => bridge.dispose());

    const res = await bridge.runTask({ task: "CHECK_ENV" });
    expect(res.ok).toBe(true);
    expect(JSON.parse(res.replyText)).toEqual({
      hasMoss: false,
      hasMosi: false,
      hasDeepSeek: false,
    });
  });
});

describe("P2-9: Pi model stopReason=error, retry-then-success, abort, and empty response", () => {
  it("reports final model error instead of completed, allows retry recovery, and handles abort/empty", async () => {
    const dir = makeTempDir("rlcd-p2-9-");
    const wsDir = path.join(dir, "ws");
    const mockScript = path.join(dir, "mock-p2-9.mjs");
    fs.writeFileSync(
      mockScript,
      `
let buf = "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "prompt") {
      send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      if (cmd.message === "CASE_FINAL_ERROR") {
        // Earlier progress text must NOT be returned as final success!
        send({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "正在读取文件..." }] } });
        send({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "upstream_503_overloaded", content: [] } });
        send({ type: "agent_end", willRetry: false });
        send({ type: "agent_settled", aborted: false });
      } else if (cmd.message === "CASE_RETRY_SUCCESS") {
        send({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "transient_429", content: [] } });
        send({ type: "agent_end", willRetry: true });
        send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "重试后已成功完成" }] } });
        send({ type: "agent_end", willRetry: false });
        send({ type: "agent_settled", aborted: false });
      } else if (cmd.message === "CASE_ABORT") {
        send({ type: "agent_settled", aborted: true });
      } else if (cmd.message === "CASE_EMPTY") {
        send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [] } });
        send({ type: "agent_settled", aborted: false });
      }
    } else {
      send({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
    }
  }
});
`,
      "utf8",
    );

    const bridge = new PiAgentBridge({
      dataDir: dir,
      workspaceDir: wsDir,
      spawnCommandOverride: { file: process.execPath, args: [mockScript] },
    });
    cleanups.push(() => bridge.dispose());

    const rErr = await bridge.runTask({ task: "CASE_FINAL_ERROR" });
    expect(rErr.ok).toBe(false);
    expect(rErr.status).toBe("error");
    expect(rErr.replyText).toBe("");
    expect(rErr.error).toContain("upstream_503_overloaded");

    const rRetry = await bridge.runTask({ task: "CASE_RETRY_SUCCESS" });
    expect(rRetry.ok).toBe(true);
    expect(rRetry.status).toBe("completed");
    expect(rRetry.replyText).toBe("重试后已成功完成");

    const rAbort = await bridge.runTask({ task: "CASE_ABORT" });
    expect(rAbort.ok).toBe(false);
    expect(rAbort.status).toBe("aborted");

    const rEmpty = await bridge.runTask({ task: "CASE_EMPTY" });
    expect(rEmpty.ok).toBe(true);
    expect(rEmpty.status).toBe("completed");
    expect(rEmpty.replyText).toBe("任务已完成。");
  });
});

describe("P2-10: Tool exceptions and real tool timeout never produce unhandledRejection", () => {
  it("catches tool throw cleanly, enforces real timeout, and prevents late state mutation", async () => {
    const dir = makeTempDir("rlcd-p2-10-");
    const wsDir = path.join(dir, "ws");
    const secretStore = makeSecretStore({ "moss-api-key": "test-key" });
    const usage = new MossUsageTracker({ dataDir: dir, secretStore });
    const mockProvider = new MockRealtimeProvider("sess-p2-10");

    const matcher = new SkillMatcherService({ getCustomDirs: () => [] });
    matcher.match = () => {
      throw new Error("EIO: disk read error");
    };

    let releaseHungPi: (() => void) | null = null;
    const piBridge = new PiAgentBridge({ dataDir: dir, workspaceDir: wsDir });
    piBridge.runTask = () =>
      new Promise((resolve) => {
        releaseHungPi = () =>
          resolve({
            ok: true,
            status: "completed",
            replyText: "LATE_REPLY_SHOULD_NOT_APPLY",
            toolsUsed: [],
            durationMs: 2000,
          });
      });
    piBridge.abortCurrentRun = async () => true;

    const rejections: unknown[] = [];
    const onRej = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRej);
    cleanups.push(() => {
      process.off("unhandledRejection", onRej);
    });

    const vc = new VoiceController({
      board: makeBoardBridge(),
      usageTracker: usage,
      dataDir: dir,
      piAgent: piBridge,
      skillMatcher: matcher,
      getWorkspaceDir: () => wsDir,
      providerFactory: () => mockProvider,
      toolTimeoutMs: 1000,
    });
    // Force short Pi timeout for fast test
    (vc as unknown as { toolTimeoutMs: number }).toolTimeoutMs = 150;
    vc.updateSettings({ agent: { enabled: true, guardMode: "tiered", toolTimeoutSec: 15 } });
    cleanups.push(async () => {
      await vc.shutdown();
      await piBridge.dispose();
    });

    expect((await vc.wake("test")).ok).toBe(true);

    // 1. Throwing tool -> returns sanitized error once, zero unhandledRejection
    mockProvider.emit("tool_call", {
      callId: "c-throw",
      name: "find_matching_skills",
      argumentsJson: JSON.stringify({ query: "test" }),
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(rejections).toHaveLength(0);
    const errRes = mockProvider.toolResults.find((x) => x.callId === "c-throw");
    expect(errRes?.output["ok"]).toBe(false);
    expect(errRes?.output["status"]).toBe("error");
    expect(String(errRes?.output["error"] ?? "")).toContain("EIO");

    // 2. Real timeout on slow local/agent tool (override agent timeout to 150ms internally for test speed)
    (vc as unknown as { settings: { agent: { toolTimeoutSec: number } } }).settings.agent.toolTimeoutSec = 0.12;
    mockProvider.emit("tool_call", {
      callId: "c-timeout",
      name: "run_pi_agent",
      argumentsJson: JSON.stringify({ task: "hang forever" }),
    });
    await new Promise((r) => setTimeout(r, 250));
    const toRes = mockProvider.toolResults.filter((x) => x.callId === "c-timeout");
    expect(toRes).toHaveLength(1);
    expect(toRes[0]?.output["status"]).toBe("timeout");

    // Late resolution MUST NOT double-send or overwrite subtitle
    releaseHungPi?.();
    await new Promise((r) => setTimeout(r, 60));
    expect(mockProvider.toolResults.filter((x) => x.callId === "c-timeout")).toHaveLength(1);
    expect(vc.getStatus().assistantSubtitle).not.toContain("LATE_REPLY_SHOULD_NOT_APPLY");
    expect(rejections).toHaveLength(0);
  });
});

describe("P2-11: Voice hangup restores work mode AND immediately pushes first work-page frame", () => {
  it("sends display_frame right after mode:work on hangup from skills and terminal pages", async () => {
    const dir = makeTempDir("rlcd-p2-11-");
    const app = new CompanionApp({
      dataDir: dir,
      autoConnectBound: false,
      enableCollectors: false,
      secretStore: makeSecretStore({ "moss-api-key": "test-key" }),
      voice: { providerFactory: () => new MockRealtimeProvider("sess-p2-11") },
    });
    const link = new MockDeviceLink();
    await app.attachActiveLink(link, "COM7", "dev-p2-11", "RLCD");
    cleanups.push(() => app.shutdown());

    // 1. Skills page wake -> hangup
    await app.setActivePage("skills");
    link.events = [];
    expect((await app.voice.wake("test")).ok).toBe(true);
    link.events = [];
    await app.voice.hangup("manual");

    const stopIdx = link.events.indexOf("voice_audio_stop");
    const workIdx = link.events.indexOf("mode:work");
    const frameIdx = link.events.indexOf("display_frame");
    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(workIdx).toBeGreaterThan(stopIdx);
    expect(frameIdx).toBeGreaterThan(workIdx);

    // 2. Terminal page wake -> hangup
    await app.setActivePage("terminal");
    await app.terminal.feedOutput("PS> hello\r\n");
    expect((await app.voice.wake("test")).ok).toBe(true);
    link.events = [];
    await app.voice.hangup("manual");

    const workIdx2 = link.events.indexOf("mode:work");
    const frameIdx2 = link.events.indexOf("display_frame");
    expect(workIdx2).toBeGreaterThanOrEqual(0);
    expect(frameIdx2).toBeGreaterThan(workIdx2);
  });
});

describe("P2-12: Board audio start failure rolls back wake and closes cloud provider", () => {
  it("handles negative ACK (false) and transport exception cleanly without entering listening", async () => {
    const dir = makeTempDir("rlcd-p2-12-");
    const secretStore = makeSecretStore({ "moss-api-key": "test-key" });

    // Case A: startBoardVoiceAudio returns false
    const pA = new MockRealtimeProvider("sess-p2-12-a");
    let restoredA = false;
    const vcA = new VoiceController({
      board: makeBoardBridge({
        startBoardVoiceAudio: async () => false,
        exitVoiceModeAndRestore: async () => {
          restoredA = true;
        },
      }),
      usageTracker: new MossUsageTracker({ dataDir: dir, secretStore }),
      dataDir: dir,
      providerFactory: () => pA,
    });
    cleanups.push(() => vcA.shutdown());

    const resA = await vcA.wake("test");
    expect(resA.ok).toBe(false);
    expect(vcA.getStatus().state).toBe("idle");
    expect(vcA.getStatus().lastError).toContain("音频启动失败");
    expect(restoredA).toBe(true);
    expect(pA.closedCount).toBeGreaterThanOrEqual(1);

    // Case B: startBoardVoiceAudio rejects
    const pB = new MockRealtimeProvider("sess-p2-12-b");
    let restoredB = false;
    const vcB = new VoiceController({
      board: makeBoardBridge({
        startBoardVoiceAudio: async () => {
          throw new Error("USB_CTRL_TIMEOUT");
        },
        exitVoiceModeAndRestore: async () => {
          restoredB = true;
        },
      }),
      usageTracker: new MossUsageTracker({ dataDir: dir, secretStore }),
      dataDir: dir,
      providerFactory: () => pB,
    });
    cleanups.push(() => vcB.shutdown());

    const resB = await vcB.wake("test");
    expect(resB.ok).toBe(false);
    expect(vcB.getStatus().state).toBe("idle");
    expect(vcB.getStatus().lastError).toContain("USB_CTRL_TIMEOUT");
    expect(restoredB).toBe(true);
    expect(pB.closedCount).toBeGreaterThanOrEqual(1);
  });
});

describe("P2-13: Pi defaults to --no-session in RAM without creating pi-voice-sessions", () => {
  it("uses --no-session by default and does not create session directory on disk", async () => {
    const dir = makeTempDir("rlcd-p2-13-");
    const wsDir = path.join(dir, "ws");
    const sessionDir = path.join(dir, "pi-voice-sessions");

    const defCmd = resolvePiRpcCommand({ sessionDir, guardExtensionPath: "guard.js" });
    expect(defCmd.args).toContain("--no-session");
    expect(defCmd.args).not.toContain("--session-dir");

    const optCmd = resolvePiRpcCommand({
      sessionDir,
      persistSession: true,
      guardExtensionPath: "guard.js",
    });
    expect(optCmd.args).toContain("--session-dir");
    expect(optCmd.args).not.toContain("--no-session");

    const mockScript = path.join(dir, "mock-nosess.mjs");
    fs.writeFileSync(
      mockScript,
      `
let buf = "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const cmd = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (cmd.type === "prompt") {
      send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } });
      send({ type: "agent_settled", aborted: false });
    } else {
      send({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
    }
  }
});
`,
      "utf8",
    );

    const bridge = new PiAgentBridge({
      dataDir: dir,
      workspaceDir: wsDir,
      spawnCommandOverride: { file: process.execPath, args: [mockScript] },
    });
    const r = await bridge.runTask({ task: "hello" });
    expect(r.ok).toBe(true);
    await bridge.dispose();

    expect(fs.existsSync(sessionDir)).toBe(false);
  });
});

describe("P2-14: JsonlLfSplitter preserves multi-byte UTF-8 Chinese & 4-byte emoji across every split offset", () => {
  it("decodes 3-byte Chinese and 4-byte emoji identically at every possible byte cut point", () => {
    const payload = JSON.stringify({ msg: "测试中文🚀😀表情与路径" }) + "\n";
    const buf = Buffer.from(payload, "utf8");

    // Exhaustive single cut at every byte index
    for (let cut = 1; cut < buf.length; cut++) {
      const splitter = new JsonlLfSplitter();
      const out = [
        ...splitter.push(buf.subarray(0, cut)),
        ...splitter.push(buf.subarray(cut)),
        ...splitter.flush(),
      ];
      expect(out).toHaveLength(1);
      expect(out[0]).not.toContain("\uFFFD");
      expect(JSON.parse(out[0]!)).toEqual({ msg: "测试中文🚀😀表情与路径" });
    }

    // 1-byte-at-a-time streaming
    const byteSplitter = new JsonlLfSplitter();
    const outBytes: string[] = [];
    for (let i = 0; i < buf.length; i++) {
      outBytes.push(...byteSplitter.push(buf.subarray(i, i + 1)));
    }
    outBytes.push(...byteSplitter.flush());
    expect(outBytes).toHaveLength(1);
    expect(JSON.parse(outBytes[0]!)).toEqual({ msg: "测试中文🚀😀表情与路径" });
  });
});

describe("P2-15: Pure USB builds omit battery telemetry from screen rendering", () => {
  it("ignores legacy battery telemetry fields and keeps Skill/Performance frames identical", async () => {
    const dir = makeTempDir("rlcd-p2-15-");
    const app = new CompanionApp({
      dataDir: dir,
      autoConnectBound: false,
      enableCollectors: false,
    });
    cleanups.push(() => app.shutdown());

    const link = new MockDeviceLink();
    await app.attachActiveLink(link, "COM6", "dev-p2-15", "RLCD");

    link.emit("telemetry", {
      bat_valid: true,
      vbat_mv: 4120,
      bat_percent: 94,
      bat_presence_unknown: true,
      shtc3_valid: true,
      temp_c: 24.5,
      humidity_pct: 48,
      rtc_valid: false,
    });
    const telA = app.getSnapshot().device.boardTelemetry;
    expect(telA?.shtc3Valid).toBe(true);
    expect(telA?.tempC).toBe(24.5);
    const skillFbA = app.renderSkillPreview().fb;

    link.emit("telemetry", {
      bat_valid: false,
      shtc3_valid: true,
      temp_c: 24.5,
      humidity_pct: 48,
      rtc_valid: false,
    });
    const telB = app.getSnapshot().device.boardTelemetry;
    const skillFbB = app.renderSkillPreview().fb;

    expect(Buffer.compare(Buffer.from(skillFbA), Buffer.from(skillFbB))).toBe(0);

    const sys = app.collectors.getSystemSnapshot();
    const perfA = renderPerformancePage(sys, telA, "ascii", true, "USB");
    const perfB = renderPerformancePage(sys, telB, "ascii", true, "USB");
    expect(Buffer.compare(Buffer.from(perfA.fb), Buffer.from(perfB.fb))).toBe(0);
  });
});

describe("P2-16: Terminal combining characters NFC equivalence and non-composable grapheme clusters", () => {
  it("renders decomposed cafe\\u0301 pixel-identical to precomposed café and distinct from cafe", async () => {
    const renderOne = async (text: string) => {
      const mgr = new ManagedTerminalManager({ fontSize: "medium", inverted: false });
      try {
        await mgr.feedOutput(text);
        return Buffer.from(mgr.renderFrame("ascii", true, false, "USB").fb);
      } finally {
        mgr.dispose();
      }
    };

    const fbPlain = await renderOne("cafe\r\n");
    const fbDecomposed = await renderOne("cafe\u0301\r\n");
    const fbPrecomposed = await renderOne("caf\u00e9\r\n");

    expect(fbDecomposed.length).toBe(ST7305_FRAME_BYTES);
    expect(Buffer.compare(fbDecomposed, fbPrecomposed)).toBe(0);
    expect(Buffer.compare(fbDecomposed, fbPlain)).not.toBe(0);

    // Non-composable multi-mark cluster must also differ from base letter
    const fbBaseA = await renderOne("a\r\n");
    const fbClusterA = await renderOne("a\u0301\u0323\r\n");
    expect(Buffer.compare(fbClusterA, fbBaseA)).not.toBe(0);
  }, 15_000);
});

describe("Web Console inline script syntax and DOM ID integrity", () => {
  it("validates authenticated and unauthenticated HTML scripts parse cleanly and reference valid IDs", () => {
    for (const authed of [false, true]) {
      const html = buildConsoleHtml(authed);
      const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
      expect(scripts.length).toBeGreaterThan(0);

      const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));
      for (const code of scripts) {
        expect(() => new Function(code)).not.toThrow();
        for (const m of code.matchAll(/\$\("([^"]+)"\)/g)) {
          expect(ids.has(m[1]!)).toBe(true);
        }
      }
    }
  });
});
