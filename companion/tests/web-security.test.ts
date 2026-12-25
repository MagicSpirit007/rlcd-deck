import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { describe, it, expect, afterEach } from "vitest";
import WebSocket from "ws";
import { CompanionApp } from "../src/companion-app.js";
import { LocalWebServer } from "../src/web/server.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startTestServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-web-test-"));
  const app = new CompanionApp({ dataDir: tmpDir, autoConnectBound: false, enableCollectors: false });
  const web = new LocalWebServer(app);
  const info = await web.listen(0);
  cleanups.push(async () => {
    await web.close();
    await app.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { app, web, info };
}

function rawRequest(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c as Uint8Array)));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

describe("LocalWebServer security boundaries (Section 4.6)", () => {
  it("rejects unauthenticated requests, evil Host headers, evil Origins, and missing CSRF tokens", async () => {
    const { web, info } = await startTestServer();
    const validHost = `127.0.0.1:${info.port}`;

    // 1. Unauthenticated API call -> 401
    const rUnauth = await rawRequest(info.port, "GET", "/api/state", { Host: validHost });
    expect(rUnauth.status).toBe(401);

    // 2. DNS rebinding / invalid Host header -> 403
    const rBadHost = await rawRequest(info.port, "GET", "/", { Host: "evil.example.com" });
    expect(rBadHost.status).toBe(403);

    // 3. Invalid bootstrap token -> 401
    const rBadTok = await rawRequest(
      info.port,
      "POST",
      "/api/auth/exchange",
      { Host: validHost, Origin: `http://${validHost}`, "Content-Type": "application/json" },
      JSON.stringify({ token: "wrong-token" }),
    );
    expect(rBadTok.status).toBe(401);

    // 4. Valid bootstrap token -> 200 + HttpOnly SameSite=Strict cookie + CSRF token
    const rLogin = await rawRequest(
      info.port,
      "POST",
      "/api/auth/exchange",
      { Host: validHost, Origin: `http://${validHost}`, "Content-Type": "application/json" },
      JSON.stringify({ token: web.bootstrapToken }),
    );
    expect(rLogin.status).toBe(200);
    const cookieHeader = String(rLogin.headers["set-cookie"]?.[0] ?? "");
    expect(cookieHeader).toContain("HttpOnly");
    expect(cookieHeader).toContain("SameSite=Strict");
    const cookiePair = cookieHeader.split(";")[0]!;
    const { csrfToken } = JSON.parse(rLogin.body) as { csrfToken: string };

    // 5. Authenticated POST WITHOUT CSRF token -> 403
    const rNoCsrf = await rawRequest(
      info.port,
      "POST",
      "/api/theme",
      { Host: validHost, Cookie: cookiePair, Origin: `http://${validHost}`, "Content-Type": "application/json" },
      JSON.stringify({ theme: "card" }),
    );
    expect(rNoCsrf.status).toBe(403);

    // 6. Authenticated POST with evil Origin (even with CSRF!) -> 403
    const rEvilOrigin = await rawRequest(
      info.port,
      "POST",
      "/api/theme",
      {
        Host: validHost,
        Cookie: cookiePair,
        Origin: "https://attacker.invalid",
        "X-CSRF-Token": csrfToken,
        "Content-Type": "application/json",
      },
      JSON.stringify({ theme: "card" }),
    );
    expect(rEvilOrigin.status).toBe(403);

    // 7. Authenticated POST with valid Origin + CSRF -> 200 and actually updates theme + preview PNG!
    const rOk = await rawRequest(
      info.port,
      "POST",
      "/api/theme",
      {
        Host: validHost,
        Cookie: cookiePair,
        Origin: `http://${validHost}`,
        "X-CSRF-Token": csrfToken,
        "Content-Type": "application/json",
      },
      JSON.stringify({ theme: "card" }),
    );
    expect(rOk.status).toBe(200);

    const rPng = await rawRequest(info.port, "GET", "/api/preview.png", {
      Host: validHost,
      Cookie: cookiePair,
    });
    expect(rPng.status).toBe(200);
    expect(rPng.headers["content-type"]).toBe("image/png");

    // 8. WebSocket upgrade rejected without cookie or with bad Origin, accepted with both
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://${validHost}/ws`, { origin: `http://${validHost}` });
        ws.on("open", () => { ws.close(); resolve(); });
        ws.on("error", reject);
      }),
    ).rejects.toThrow();

    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://${validHost}/ws`, {
          origin: "http://evil.invalid",
          headers: { Cookie: cookiePair },
        });
        ws.on("open", () => { ws.close(); resolve(); });
        ws.on("error", reject);
      }),
    ).rejects.toThrow();

    const wsWelcome = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://${validHost}/ws`, {
        origin: `http://${validHost}`,
        headers: { Cookie: cookiePair },
      });
      ws.on("message", (d) => {
        ws.close();
        resolve(d.toString("utf8"));
      });
      ws.on("error", reject);
    });
    expect(JSON.parse(wsWelcome).type).toBe("welcome");
  });
});
