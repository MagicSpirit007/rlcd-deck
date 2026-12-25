import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { buildConsoleHtml } from "./ui-html.js";
import type { CompanionApp } from "../companion-app.js";
import { buildSyncPayload, ITEMS_PER_PAGE, SKILLS_SYNC_MAX_BYTES, type SkillGroup, type SkillPosition, type ThemeId } from "../skills/store.js";
import { cliCredential } from "../cli/protocol.js";
import { isWorkPage, parseLayout } from "../renderer/layout.js";
import { DECK_ICON_PATH } from "../renderer/mark.js";

const MAX_BODY_BYTES = 256 * 1024;
const SESSION_COOKIE = "rlcd_deck_sid";
const SESSION_SECRET_KEY = "web-session-secret";
const SESSION_TTL_SEC = 30 * 24 * 3600; // 30 days (survives companion restart & Windows reboot)
const CLI_ROUTES = new Set([
  "GET /api/cli/state", "GET /api/discover", "GET /api/skills/match", "GET /api/preview.png",
  "PUT /api/groups", "PUT /api/layout", "POST /api/theme", "POST /api/page", "POST /api/device/sync",
]);

interface SessionRecord {
  id: string;
  csrfToken: string;
  createdAt: number;
}

function timingSafeStrEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = v;
  }
  return out;
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("BODY_TOO_LARGE");
    }
    chunks.push(buf);
  }
  if (total === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("INVALID_JSON_OBJECT");
  }
  return parsed as Record<string, unknown>;
}

export class LocalWebServer {
  private readonly app: CompanionApp;
  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly signingSecret: string;
  private readonly wsClients = new Set<WebSocket>();
  public readonly bootstrapToken: string;
  private boundPort = 0;
  private cliToken?: string;

  constructor(app: CompanionApp, bootstrapToken?: string) {
    this.app = app;
    this.bootstrapToken = bootstrapToken ?? crypto.randomBytes(24).toString("base64url");
    let secret = app.secretStore.get(SESSION_SECRET_KEY)?.trim() ?? "";
    if (!secret || secret.length < 32) {
      secret = crypto.randomBytes(32).toString("hex");
      app.secretStore.set(SESSION_SECRET_KEY, secret);
    }
    this.signingSecret = secret;
    this.server = http.createServer((req, res) => {
      this.handleHttp(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
    });

    this.wss = new WebSocketServer({ noServer: true });
    this.server.on("upgrade", (req, socket, head) => {
      if (!this.isValidHost(req.headers.host) || !this.isValidOrigin(req.headers.origin, true)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      const sess = this.getSession(req);
      if (!sess) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort}`);
      if (url.pathname !== "/ws") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wsClients.add(ws);
        ws.on("close", () => this.wsClients.delete(ws));
        ws.on("message", (raw) => {
          try {
            const text = typeof raw === "string" ? raw : raw.toString("utf8");
            if (text.length > 32 * 1024) return;
            const msg = JSON.parse(text) as Record<string, unknown>;
            const type = typeof msg["type"] === "string" ? msg["type"] : "";
            if (type.startsWith("terminal_")) {
              const out = this.app.handleWebTerminalEvent(msg);
              if (out.copiedText && ws.readyState === ws.OPEN) {
                ws.send(JSON.stringify({ type: "terminal_copied", text: out.copiedText }));
              }
            }
          } catch {
            // ignore malformed frames
          }
        });
        ws.send(JSON.stringify({ type: "welcome", state: this.app.getSnapshot() }));
      });
    });

    this.app.on("changed", () => {
      if (this.wsClients.size === 0) return;
      const msg = JSON.stringify({ type: "state_changed", snapshot: this.app.getSnapshot() });
      for (const ws of this.wsClients) {
        if (ws.readyState === ws.OPEN) ws.send(msg);
      }
    });
  }

  async listen(port = 18420): Promise<{ host: string; port: number; url: string }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    const addr = this.server.address();
    this.boundPort = typeof addr === "object" && addr ? addr.port : port;
    return {
      host: "127.0.0.1",
      port: this.boundPort,
      url: `http://127.0.0.1:${this.boundPort}`,
    };
  }

  // Only the production entry point opts in, after successfully binding the loopback port.
  enableCli(): boolean {
    if (!this.server.listening || !this.boundPort) return false;
    const token = crypto.randomBytes(32).toString("base64url");
    try {
      if (!this.app.secretStore.set(cliCredential(this.boundPort), token)) return false;
      this.cliToken = token;
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    if (this.cliToken) {
      this.cliToken = undefined;
      try { this.app.secretStore.delete(cliCredential(this.boundPort)); } catch { /* Inactive after close. */ }
    }
    for (const ws of this.wsClients) {
      ws.terminate();
    }
    this.wsClients.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private isValidHost(host: string | undefined): boolean {
    if (!host) return false;
    return host === `127.0.0.1:${this.boundPort}` || host === `localhost:${this.boundPort}`;
  }

  private isValidOrigin(origin: string | undefined, required: boolean): boolean {
    if (!origin) return !required;
    return (
      origin === `http://127.0.0.1:${this.boundPort}` ||
      origin === `http://localhost:${this.boundPort}`
    );
  }

  private signSessionToken(id: string, expSec: number): string {
    return crypto
      .createHmac("sha256", this.signingSecret)
      .update(`sid:${id}:${expSec}`)
      .digest("base64url");
  }

  private deriveCsrfToken(id: string, expSec: number): string {
    return crypto
      .createHmac("sha256", this.signingSecret)
      .update(`csrf:${id}:${expSec}`)
      .digest("base64url");
  }

  private createSession(): SessionRecord {
    const rawId = crypto.randomBytes(18).toString("base64url");
    const expSec = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
    const sig = this.signSessionToken(rawId, expSec);
    return {
      id: `${rawId}.${expSec}.${sig}`,
      csrfToken: this.deriveCsrfToken(rawId, expSec),
      createdAt: Date.now(),
    };
  }

  private getSession(req: http.IncomingMessage): SessionRecord | null {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE];
    if (!sid) return null;
    const parts = sid.split(".");
    if (parts.length !== 3) return null;
    const [rawId, expStr, sig] = parts;
    if (!rawId || !expStr || !sig) return null;
    const expSec = Number(expStr);
    if (!Number.isFinite(expSec) || expSec <= Math.floor(Date.now() / 1000)) return null;
    const expectedSig = this.signSessionToken(rawId, expSec);
    if (!timingSafeStrEqual(sig, expectedSig)) return null;
    return {
      id: sid,
      csrfToken: this.deriveCsrfToken(rawId, expSec),
      createdAt: (expSec - SESSION_TTL_SEC) * 1000,
    };
  }

  private setSessionCookie(res: http.ServerResponse, sid: string): void {
    res.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_SEC}`,
    );
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify(body));
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.isValidHost(req.headers.host)) {
      this.sendJson(res, 403, { error: "Forbidden host" });
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort}`);
    const pathname = url.pathname;

    // Security headers on all responses
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");

    const cli = req.headers.authorization !== undefined;
    if (cli) {
      if (!this.cliToken || !timingSafeStrEqual(req.headers.authorization!, "Bearer " + this.cliToken)) {
        this.sendJson(res, 401, { error: "CLI 授权失效，请重新运行命令" });
        return;
      }
      if (req.headers.origin !== undefined || req.headers.cookie !== undefined || !CLI_ROUTES.has(method + " " + pathname)) {
        this.sendJson(res, 403, { error: "CLI 无权访问此接口" });
        return;
      }
    }

    if (method === "GET" && pathname === "/favicon.ico") {
      const icon = await readFile(DECK_ICON_PATH);
      res.writeHead(200, { "Content-Type": "image/x-icon", "Cache-Control": "no-cache" });
      res.end(icon);
      return;
    }

    // Root HTML & one-time query token exchange
    if (method === "GET" && pathname === "/") {
      const qToken = url.searchParams.get("token");
      if (qToken && timingSafeStrEqual(qToken, this.bootstrapToken)) {
        const sess = this.createSession();
        this.setSessionCookie(res, sess.id);
        res.writeHead(302, { Location: "/", "Cache-Control": "no-store" });
        res.end();
        return;
      }
      const sess = this.getSession(req);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'self'; img-src 'self' blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*",
      });
      res.end(buildConsoleHtml(sess !== null));
      return;
    }

    // Origin check on all non-GET/HEAD requests
    if (method !== "GET" && method !== "HEAD") {
      if (!this.isValidOrigin(req.headers.origin, false)) {
        this.sendJson(res, 403, { error: "Invalid Origin" });
        return;
      }
    }

    // Bootstrap token exchange endpoint
    if (method === "POST" && pathname === "/api/auth/exchange") {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        this.sendJson(res, 400, { error: String(e) });
        return;
      }
      const tok = typeof body["token"] === "string" ? body["token"] : "";
      if (!tok || !timingSafeStrEqual(tok, this.bootstrapToken)) {
        this.sendJson(res, 401, { error: "Invalid bootstrap token" });
        return;
      }
      const sess = this.createSession();
      this.setSessionCookie(res, sess.id);
      this.sendJson(res, 200, { ok: true, csrfToken: sess.csrfToken });
      return;
    }

    // Browser requests still need a signed session and, for writes, a CSRF token.
    const sess = cli ? null : this.getSession(req);
    if (!sess && !cli) {
      this.sendJson(res, 401, { error: "Authentication required" });
      return;
    }

    if (sess && method !== "GET" && method !== "HEAD") {
      const hdr = typeof req.headers["x-csrf-token"] === "string" ? req.headers["x-csrf-token"] : "";
      if (!hdr || !timingSafeStrEqual(hdr, sess.csrfToken)) {
        this.sendJson(res, 403, { error: "Invalid or missing CSRF token" });
        return;
      }
    }

    if (cli && method === "GET" && pathname === "/api/cli/state") {
      this.sendJson(res, 200, this.app.getCliState());
      return;
    }

    if (sess && method === "GET" && pathname === "/api/session") {
      this.sendJson(res, 200, { authenticated: true, csrfToken: sess.csrfToken });
      return;
    }

    if (method === "GET" && pathname === "/api/state") {
      const snapshot = await this.app.getSnapshotWithPorts();
      this.sendJson(res, 200, snapshot);
      return;
    }

    if (method === "GET" && pathname === "/api/device/stats") {
      const diag = await this.app.getBoardDiagnostics();
      this.sendJson(res, diag.ok ? 200 : 503, diag);
      return;
    }

    if (method === "GET" && pathname === "/api/system/autostart") {
      this.sendJson(res, 200, { ok: true, autoStart: this.app.getAutoStartStatus() });
      return;
    }

    if (method === "GET" && pathname === "/api/discover") {
      const skills = this.app.discoverSkills();
      this.sendJson(res, 200, { skills });
      return;
    }

    if (method === "GET" && pathname === "/api/skills/match") {
      const q = (url.searchParams.get("q") ?? "").trim();
      const topK = Number(url.searchParams.get("topK") ?? "3");
      const matched = this.app.matchSkills(q, Number.isFinite(topK) ? topK : 3);
      this.sendJson(res, 200, { ok: true, ...matched });
      return;
    }

    let body: Record<string, unknown> = {};
    if (method === "POST" || method === "PUT" || method === "DELETE") {
      try {
        body = await readJsonBody(req);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.sendJson(res, msg === "BODY_TOO_LARGE" ? 413 : 400, { error: msg });
        return;
      }
    }

    const preview = pathname === "/api/preview.png";
    const editingList = pathname === "/api/groups" && method === "PUT";
    let position: SkillPosition | undefined;
    if ((cli && (editingList || preview || pathname === "/api/page" || pathname === "/api/device/sync")) ||
        (editingList && body["expectedVersion"] !== undefined)) {
      const state = this.app.store.getState();
      const expected = preview ? Number(url.searchParams.get("expectedVersion")) : body["expectedVersion"];
      if (expected !== state.skillsVersion) {
        this.sendJson(res, 409, { error: "清单已由其他窗口或命令修改，请保留草稿并重新读取最新版本", version: state.skillsVersion });
        return;
      }
      if (cli && (preview || pathname === "/api/page")) {
        const page = preview ? url.searchParams.get("page") : body["page"];
        if (!isWorkPage(page)) {
          this.sendJson(res, 400, { error: "页面无效" });
          return;
        }
        if (page === "skills") {
          const g = preview ? Number(url.searchParams.get("groupIndex")) : body["groupIndex"];
          const p = preview ? Number(url.searchParams.get("pageIndex")) : body["pageIndex"];
          if (typeof g !== "number" || typeof p !== "number" || !Number.isInteger(g) || !Number.isInteger(p) ||
              !state.groups[g] || p < 0 || p >= Math.max(1, Math.ceil(state.groups[g].items.length / ITEMS_PER_PAGE))) {
            this.sendJson(res, 400, { error: "分组或页码无效" });
            return;
          }
          position = { groupIndex: g, pageIndex: p };
        }
      }
    }
    if ((preview && (method === "GET" || method === "POST")) || (method === "PUT" && pathname === "/api/layout")) {
      const requested = method === "GET" ? url.searchParams.get("page") : body?.["page"];
      const page = isWorkPage(requested) ? requested : undefined;
      const layout = page && method !== "GET" ? parseLayout(page, body["layout"]) : undefined;
      if (method !== "GET" && (!page || !layout)) {
        this.sendJson(res, 400, { error: "页面或显示内容无效" });
        return;
      }
      if (method === "PUT" && page && layout) {
        await this.app.setPageLayout(page, layout);
        this.sendJson(res, 200, { ok: true, page, layout });
        return;
      }
      const rendered = this.app.renderCurrentPreview(page, layout ?? undefined, position);
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "no-store",
        "X-Active-Page": rendered.page,
        "X-Truncated-Count": String(rendered.truncatedIds.length),
        "X-Missing-Chars": encodeURIComponent(rendered.missingOfflineChars.join("")),
        "X-Page-Info": encodeURIComponent(rendered.pageInfo),
      });
      res.end(rendered.png);
      return;
    }

    if (method === "POST" && pathname === "/api/scan-dirs") {
      const dirs = Array.isArray(body["dirs"])
        ? body["dirs"].filter((x): x is string => typeof x === "string")
        : [];
      this.app.setCustomScanDirs(dirs);
      this.sendJson(res, 200, { ok: true, state: this.app.getSnapshot() });
      return;
    }

    if (editingList) {
      if (!Array.isArray(body["groups"])) {
        this.sendJson(res, 400, { error: "groups array required" });
        return;
      }
      const groups = body["groups"] as SkillGroup[];
      if (cli) {
        const validText = (v: unknown, max: number) => typeof v === "string" && v === v.trim() && v.length <= max;
        if (!groups.length || groups.some(g => !g?.id || !validText(g.id, 128) || !g.name || !validText(g.name, 32) ||
            !Array.isArray(g.items) || g.items.some(i => !i?.id || !validText(i.id, 128) ||
              !validText(i.trigger, 48) || !validText(i.summary, 120) ||
              (i.source !== undefined && typeof i.source !== "string") || (i.optIn !== undefined && typeof i.optIn !== "boolean")))) {
          this.sendJson(res, 400, { error: "清单格式或长度无效" });
          return;
        }
        const version = this.app.store.getState().skillsVersion + 1;
        const payload = buildSyncPayload({ groups, skillsVersion: version });
        const result = { version, payloadBytes: payload.jsonBytes.length, maxBytes: SKILLS_SYNC_MAX_BYTES,
          exceedsLimit: payload.exceedsLimit };
        if (payload.exceedsLimit) {
          this.sendJson(res, 413, { ...result, error: "清单超出设备容量 " + result.payloadBytes + "/" + result.maxBytes + " B" });
          return;
        }
        const dryRun = body["dryRun"] === true;
        if (!dryRun) await this.app.updateGroups(groups);
        this.sendJson(res, 200, { ok: true, ...result, dryRun, saved: !dryRun });
        return;
      }
      await this.app.updateGroups(groups);
      this.sendJson(res, 200, { ok: true, snapshot: this.app.getSnapshot() });
      return;
    }

    if (method === "POST" && pathname === "/api/theme") {
      const theme: ThemeId = body["theme"] === "card" ? "card" : "ascii";
      await this.app.setTheme(theme);
      this.sendJson(res, 200, { ok: true, theme });
      return;
    }

    if (method === "POST" && pathname === "/api/page") {
      const raw = body["page"];
      const page = isWorkPage(raw) ? raw : "skills";
      await this.app.setActivePage(page, position);
      this.sendJson(res, 200, { ok: true, page });
      return;
    }

    if (method === "POST" && pathname === "/api/terminal/start") {
      const status = this.app.terminal.start();
      this.sendJson(res, 200, { ok: true, terminal: status });
      return;
    }

    if (method === "POST" && pathname === "/api/terminal/restart") {
      const status = this.app.terminal.restart();
      this.sendJson(res, 200, { ok: true, terminal: status });
      return;
    }

    if (method === "POST" && pathname === "/api/terminal/stop") {
      this.app.terminal.stop();
      this.sendJson(res, 200, { ok: true, terminal: this.app.terminal.getStatus() });
      return;
    }

    if (method === "POST" && pathname === "/api/terminal/settings") {
      const patch: Record<string, unknown> = {};
      if (body["profile"] === "pi" || body["profile"] === "pwsh") patch["profile"] = body["profile"];
      if (body["fontSize"] === "small" || body["fontSize"] === "medium" || body["fontSize"] === "large") {
        patch["fontSize"] = body["fontSize"];
      }
      if (typeof body["inverted"] === "boolean") patch["inverted"] = body["inverted"];
      if (typeof body["bootPresetEnabled"] === "boolean") {
        patch["bootPresetEnabled"] = body["bootPresetEnabled"];
      }
      if (typeof body["activePresetId"] === "string") {
        patch["activePresetId"] = body["activePresetId"];
      }
      if (typeof body["cwd"] === "string" && body["cwd"].trim()) {
        patch["cwd"] = body["cwd"].trim();
      }
      if (Array.isArray(body["presets"])) patch["presets"] = body["presets"];
      const updated = this.app.updateTerminalSettings(patch);
      this.sendJson(res, 200, { ok: true, settings: updated, terminal: this.app.terminal.getStatus() });
      return;
    }

    if (method === "POST" && pathname === "/api/workspace") {
      const dir = typeof body["dir"] === "string" ? body["dir"].trim() : "";
      if (!dir) {
        this.sendJson(res, 400, { error: "dir required" });
        return;
      }
      const resWs = this.app.setWorkspaceDir(dir);
      this.sendJson(res, 200, { ok: true, workspace: resWs, state: this.app.getSnapshot().state });
      return;
    }

    if (method === "POST" && pathname === "/api/workspace/open") {
      const opened = this.app.openWorkspaceInExplorer();
      this.sendJson(res, opened ? 200 : 500, {
        ok: opened,
        dir: this.app.store.getState().workspaceDir,
      });
      return;
    }

    if (method === "POST" && pathname === "/api/terminal/screen-control") {
      const patch: Record<string, unknown> = {};
      if (typeof body["enabled"] === "boolean") patch["enabled"] = body["enabled"];
      if (typeof body["hotkey"] === "string") patch["hotkey"] = body["hotkey"];
      if (typeof body["edgeCrossingEnabled"] === "boolean") {
        patch["edgeCrossingEnabled"] = body["edgeCrossingEnabled"];
      }
      if (body["edge"] === "bottom" || body["edge"] === "right" || body["edge"] === "left") {
        patch["edge"] = body["edge"];
      }
      if (typeof body["edgeDwellMs"] === "number") patch["edgeDwellMs"] = body["edgeDwellMs"];
      if (typeof body["edgeSpanStartPct"] === "number") {
        patch["edgeSpanStartPct"] = body["edgeSpanStartPct"];
      }
      if (typeof body["edgeSpanEndPct"] === "number") {
        patch["edgeSpanEndPct"] = body["edgeSpanEndPct"];
      }
      if (typeof body["pointerSensitivity"] === "number") {
        patch["pointerSensitivity"] = body["pointerSensitivity"];
      }
      if (typeof body["pauseInFullscreen"] === "boolean") {
        patch["pauseInFullscreen"] = body["pauseInFullscreen"];
      }
      const updated = this.app.updateScreenControlSettings(patch);
      this.sendJson(res, 200, {
        ok: true,
        settings: updated,
        screenControl: this.app.screenControl.getStatus(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/terminal/screen-control/capture") {
      const capture = body["capture"] !== false;
      const ok = this.app.setScreenControlCaptured(capture);
      this.sendJson(res, ok ? 200 : 400, {
        ok,
        screenControl: this.app.screenControl.getStatus(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/terminal/input") {
      const text = typeof body["data"] === "string" ? body["data"].slice(0, 4096) : "";
      const written = text ? this.app.terminal.writeFromConsole(text) : false;
      this.sendJson(res, written ? 200 : 400, { ok: written });
      return;
    }

    if (method === "POST" && pathname === "/api/monitoring/refresh") {
      await this.app.collectors.refreshAll();
      await this.app.pushCurrentFrame(false);
      this.sendJson(res, 200, { ok: true, monitoring: this.app.getSnapshot().monitoring });
      return;
    }

    if (method === "POST" && pathname === "/api/settings/sensor") {
      const off = typeof body["shtc3TempOffsetC"] === "number" ? body["shtc3TempOffsetC"] : 0;
      await this.app.setShtc3TempOffset(off);
      this.sendJson(res, 200, {
        ok: true,
        shtc3TempOffsetC: this.app.store.getState().shtc3TempOffsetC,
      });
      return;
    }

    if (method === "POST" && pathname === "/api/credentials/deepseek") {
      const key = typeof body["apiKey"] === "string" ? body["apiKey"].trim() : "";
      if (!key) {
        this.app.collectors.deepseek.clearApiKey();
        this.sendJson(res, 200, { ok: true, configured: false });
        return;
      }
      const saved = this.app.collectors.deepseek.setApiKey(key);
      this.sendJson(res, saved ? 200 : 500, {
        ok: saved,
        configured: this.app.collectors.deepseek.isConfigured(),
        error: saved ? undefined : "无法写入 Windows 系统凭证库",
      });
      return;
    }

    if (method === "POST" && pathname === "/api/credentials/moss") {
      const key = typeof body["apiKey"] === "string" ? body["apiKey"].trim() : "";
      if (!key) {
        this.app.mossUsage.clearApiKey();
        this.sendJson(res, 200, { ok: true, configured: false });
        return;
      }
      const saved = this.app.mossUsage.setApiKey(key);
      this.sendJson(res, saved ? 200 : 500, {
        ok: saved,
        configured: this.app.mossUsage.isConfigured(),
        error: saved ? undefined : "无法写入 Windows 系统凭证库",
      });
      return;
    }

    if (method === "POST" && pathname === "/api/voice/settings") {
      const patch: Record<string, unknown> = {};
      if (typeof body["model"] === "string") patch["model"] = body["model"];
      if (typeof body["voiceName"] === "string") patch["voiceName"] = body["voiceName"];
      if (body["skin"] === "bot_emotion" || body["skin"] === "kawaii") patch["skin"] = body["skin"];
      if (body["replyLanguage"] === "zh" || body["replyLanguage"] === "en" || body["replyLanguage"] === "auto") {
        patch["replyLanguage"] = body["replyLanguage"];
      }
      if (typeof body["idleTimeoutSec"] === "number") patch["idleTimeoutSec"] = body["idleTimeoutSec"];
      if (typeof body["personaName"] === "string") patch["personaName"] = body["personaName"];
      if (typeof body["instructions"] === "string") patch["instructions"] = body["instructions"];
      if (typeof body["maxSessionSec"] === "number") patch["maxSessionSec"] = body["maxSessionSec"];
      if (typeof body["volumeDb"] === "number") patch["volumeDb"] = body["volumeDb"];
      if (typeof body["micGainDb"] === "number") patch["micGainDb"] = body["micGainDb"];
      if (typeof body["refGainDb"] === "number") patch["refGainDb"] = body["refGainDb"];
      if (body["aecNlpLevel"] === 0 || body["aecNlpLevel"] === 1 || body["aecNlpLevel"] === 2) {
        patch["aecNlpLevel"] = body["aecNlpLevel"];
      }
      if (body["agent"] && typeof body["agent"] === "object" && !Array.isArray(body["agent"])) {
        patch["agent"] = body["agent"];
      }
      const updated = this.app.updateVoiceSettings(patch);
      this.sendJson(res, 200, { ok: true, settings: updated, voice: this.app.voice.getStatus() });
      return;
    }

    if (method === "POST" && pathname === "/api/voice/agent/reset") {
      const clearPersisted = body["clearPersisted"] === true;
      const ok = await this.app.piAgent.resetSession(clearPersisted);
      this.sendJson(res, ok ? 200 : 500, { ok, agent: this.app.piAgent.getStatus() });
      return;
    }

    if (method === "POST" && pathname === "/api/voice/agent/abort") {
      const ok = await this.app.piAgent.abortCurrentRun();
      this.sendJson(res, 200, { ok, agent: this.app.piAgent.getStatus() });
      return;
    }

    if (method === "POST" && pathname === "/api/voice/agent/confirm") {
      const pendingActionId =
        typeof body["pendingActionId"] === "string" ? body["pendingActionId"].trim() : "";
      const approve = body["approve"] === true;
      if (!pendingActionId) {
        this.sendJson(res, 400, { ok: false, error: "pendingActionId required" });
        return;
      }
      const confirmRes = await this.app.confirmVoiceAgentAction(pendingActionId, approve);
      this.sendJson(res, confirmRes.ok ? 200 : 400, {
        ...confirmRes,
        agent: this.app.piAgent.getStatus(),
        voice: this.app.voice.getStatus(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/voice/kws") {
      const kwsPatch: Record<string, unknown> = {};
      if (typeof body["enabled"] === "boolean") kwsPatch["enabled"] = body["enabled"];
      if (typeof body["modelDir"] === "string") kwsPatch["modelDir"] = body["modelDir"];
      if (typeof body["defaultBoost"] === "number") kwsPatch["defaultBoost"] = body["defaultBoost"];
      if (typeof body["defaultThreshold"] === "number") kwsPatch["defaultThreshold"] = body["defaultThreshold"];
      if (typeof body["cooldownMs"] === "number") kwsPatch["cooldownMs"] = body["cooldownMs"];
      if (Array.isArray(body["keywords"])) {
        kwsPatch["keywords"] = body["keywords"];
      }
      const kwsRes = await this.app.updateKwsConfig(kwsPatch);
      this.sendJson(res, kwsRes.ok ? 200 : 400, {
        ok: kwsRes.ok,
        errors: kwsRes.errors,
        kws: this.app.voice.kws.getStatus(),
        voice: this.app.voice.getStatus(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/voice/kws/validate") {
      const keywords = Array.isArray(body["keywords"]) ? body["keywords"] : [];
      const val = this.app.voice.kws.validateKeywords(keywords);
      this.sendJson(res, val.ok ? 200 : 400, val);
      return;
    }

    if (method === "POST" && pathname === "/api/voice/preview-expression") {
      const name = typeof body["name"] === "string" ? body["name"] : "idle";
      const effect = typeof body["effect"] === "string" ? body["effect"] : undefined;
      const applied = await this.app.voice.previewExpression(name, effect);
      this.sendJson(res, applied ? 200 : 409, {
        ok: applied,
        error: applied ? undefined : "设备未连接，无法在屏幕上预览表情",
        voice: this.app.voice.getStatus(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/voice/mute") {
      const muted = Boolean(body["muted"]);
      await this.app.voice.setMuted(muted);
      this.app.store.setVoiceSettings(this.app.voice.getSettings());
      this.sendJson(res, 200, { ok: true, muted, voice: this.app.voice.getStatus() });
      return;
    }

    if (method === "POST" && pathname === "/api/voice/wake") {
      const wakeRes = await this.app.voice.wake("web_manual");
      this.sendJson(res, wakeRes.ok ? 200 : 400, { ...wakeRes, voice: this.app.voice.getStatus() });
      return;
    }

    if (method === "POST" && pathname === "/api/voice/hangup") {
      await this.app.voice.hangup("web_hangup");
      this.sendJson(res, 200, { ok: true, voice: this.app.voice.getStatus() });
      return;
    }

    if (method === "POST" && pathname === "/api/voice/reconcile") {
      const records = await this.app.mossUsage.reconcileAllPending();
      this.sendJson(res, 200, {
        ok: true,
        reconciled: records.length,
        summary: this.app.mossUsage.getStatusSnapshot(this.app.voice.getStatus().state),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/voice/clear-402") {
      this.app.mossUsage.clearBillingAlert402();
      this.sendJson(res, 200, {
        ok: true,
        summary: this.app.mossUsage.getStatusSnapshot(this.app.voice.getStatus().state),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/navigate") {
      const g = typeof body["groupIndex"] === "number" ? body["groupIndex"] : 0;
      const p = typeof body["pageIndex"] === "number" ? body["pageIndex"] : 0;
      await this.app.navigate(g, p);
      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && pathname === "/api/device/bind") {
      const portPath = typeof body["portPath"] === "string" ? body["portPath"] : "";
      if (!portPath) {
        this.sendJson(res, 400, { error: "portPath required" });
        return;
      }
      try {
        const resBind = await this.app.bindAndConnect(portPath);
        this.sendJson(res, 200, { ok: true, ...resBind });
      } catch (err) {
        this.sendJson(res, 502, { ok: false, error: String(err) });
      }
      return;
    }

    if (method === "POST" && pathname === "/api/device/unbind") {
      await this.app.unbindDevice();
      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && pathname === "/api/device/sync") {
      const syncRes = await this.app.syncSkillsNow();
      this.sendJson(res, syncRes.ok ? 200 : 400, syncRes);
      return;
    }

    // ----- M4: Custom JSONPath Balances, Optional MOSS MCP & Windows Autostart -----

    if (method === "POST" && pathname === "/api/balances/custom") {
      const id = typeof body["id"] === "string" ? body["id"] : "";
      const name = typeof body["name"] === "string" ? body["name"] : id;
      const urlStr = typeof body["url"] === "string" ? body["url"] : "";
      const valueJsonPath = typeof body["valueJsonPath"] === "string" ? body["valueJsonPath"] : "";
      const apiKey = typeof body["apiKey"] === "string" ? body["apiKey"] : undefined;
      const up = this.app.upsertCustomBalance(
        {
          id,
          name,
          enabled: body["enabled"] !== false,
          url: urlStr,
          method: body["method"] === "POST" ? "POST" : "GET",
          authHeaderName: typeof body["authHeaderName"] === "string" ? body["authHeaderName"] : "Authorization",
          authPrefix: typeof body["authPrefix"] === "string" ? body["authPrefix"] : "Bearer ",
          valueJsonPath,
          currencyJsonPath: typeof body["currencyJsonPath"] === "string" ? body["currencyJsonPath"] : undefined,
          fixedCurrency: typeof body["fixedCurrency"] === "string" ? body["fixedCurrency"] : undefined,
          unitLabel: typeof body["unitLabel"] === "string" ? body["unitLabel"] : undefined,
          pollMs: typeof body["pollMs"] === "number" ? body["pollMs"] : undefined,
          timeoutMs: typeof body["timeoutMs"] === "number" ? body["timeoutMs"] : undefined,
        },
        apiKey,
      );
      this.sendJson(res, up.ok ? 200 : 400, {
        ok: up.ok,
        error: up.error,
        customBalances: this.app.collectors.customBalances.getSnapshots(),
      });
      return;
    }

    if (method === "DELETE" && pathname === "/api/balances/custom") {
      const id = typeof body["id"] === "string" ? body["id"] : "";
      const removed = id ? this.app.removeCustomBalance(id) : false;
      this.sendJson(res, removed ? 200 : 404, {
        ok: removed,
        customBalances: this.app.collectors.customBalances.getSnapshots(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/credentials/moss-mcp") {
      const token = typeof body["token"] === "string" ? body["token"].trim() : "";
      const endpointUrl = typeof body["endpointUrl"] === "string" ? body["endpointUrl"].trim() : undefined;
      if (!token) {
        this.app.clearMossMcpAuth();
        this.sendJson(res, 200, { ok: true, authorized: false, mossMcp: this.app.collectors.mossMcp.getSnapshot() });
        return;
      }
      const resAuth = this.app.setMossMcpAuth(token, endpointUrl);
      this.sendJson(res, resAuth.ok ? 200 : 400, {
        ok: resAuth.ok,
        error: resAuth.error,
        authorized: this.app.collectors.mossMcp.isAuthorized(),
        mossMcp: this.app.collectors.mossMcp.getSnapshot(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/system/autostart") {
      const enabled = Boolean(body["enabled"]);
      const status = this.app.setAutoStartEnabled(enabled);
      this.sendJson(res, 200, { ok: true, autoStart: status });
      return;
    }

    this.sendJson(res, 404, { error: "Not found" });
  }
}
