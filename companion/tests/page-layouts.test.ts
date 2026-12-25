import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { describe, expect, it, vi } from "vitest";
import { DELIVERED_PAGES } from "../src/collectors/types.js";
import { MemorySecretStore } from "../src/collectors/win32-native.js";
import { CompanionApp } from "../src/companion-app.js";
import { defaultLayout, loadLayouts, parseLayout, type PageLayout } from "../src/renderer/layout.js";
import { DECK_ICON_PATH } from "../src/renderer/mark.js";
import { rgbaToSt7305 } from "../src/renderer/st7305.js";
import { buildSyncPayload, createDefaultState, SkillStore } from "../src/skills/store.js";
import type { DeviceLink } from "../src/transport/device-link.js";
import { ST7305_FRAME_BYTES } from "../src/transport/protocol.js";
import { LocalWebServer } from "../src/web/server.js";

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-layout-"));
  const state = createDefaultState();
  state.workspaceDir = dir;
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  const app = new CompanionApp({
    dataDir: dir, autoConnectBound: false, enableCollectors: false, secretStore: new MemorySecretStore(),
  });
  return { app, dir, async dispose() {
    await app.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  } };
}

class DisplayLink extends EventEmitter implements DeviceLink {
  readonly transport = "usb";
  readonly linkId = "test";
  readonly deviceId = "test-board";
  readonly helloAck = null;
  readonly endpointLabel = "test-usb";
  frames: Uint8Array[] = [];
  async sendCtrlRequest() { return { ok: true }; }
  async sendRawBytes() {}
  sendAudioDown() {}
  dropPendingAudioDown() {}
  async setMode() { return { ok: true }; }
  async close() {}
  sendDisplayFrame(fb: Uint8Array) {
    this.frames.push(fb.slice());
    return { seq: this.frames.length, compressed: false, wireBytes: fb.length,
      payloadBytes: fb.length, written: Promise.resolve() };
  }
}

describe("Display layouts", () => {
  it("cycles all command pages and groups with BOOT without changing the visual theme or content version", async () => {
    const { app, dir, dispose } = fixture();
    const link = new DisplayLink();
    try {
      await app.attachActiveLink(link, link.endpointLabel, link.deviceId);
      // The first sync removes the pending marker from the footer.
      await vi.waitFor(() => expect(app.store.getSyncSummary().deviceConfirmed).toBe(true));
      const before = app.store.getState();
      const codex = app.renderSkillPreview();
      expect(codex.groupName).toBe("Codex 常用命令");
      let eventId = 0;
      for (const [groupIndex, group] of before.groups.entries()) {
        const first = app.renderSkillPreview();
        expect(first).toMatchObject({ groupIndex, groupName: group.name, pageIndex: 0 });
        for (let i = 1; i <= first.pageCount; i++) {
          await app.handleBoardInput({ gesture: "boot_short", event_id: ++eventId });
          const current = app.renderSkillPreview();
          expect(current.pageIndex).toBe(i % first.pageCount);
          expect(Buffer.compare(link.frames.at(-1)!, current.fb)).toBe(0);
          if (i < first.pageCount) expect(current.png).not.toEqual(first.png);
        }
        if (first.pageCount > 1) await app.handleBoardInput({ gesture: "boot_short", event_id: ++eventId });
        await app.handleBoardInput({ gesture: "boot_double", event_id: ++eventId });
      }
      expect(new SkillStore(dir).getState()).toMatchObject({
        activeGroupIndex: 0, activePageIndex: 0, theme: before.theme, skillsVersion: before.skillsVersion,
      });
      expect(Buffer.compare(link.frames.at(-1)!, codex.fb)).toBe(0);
    } finally {
      await dispose();
    }
  });

  it("loads old saves, repairs each invalid page independently, and never changes the offline list", () => {
    const { layouts, ...old } = createDefaultState();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-migrate-"));
    try {
      fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(old));
      const store = new SkillStore(dir);
      expect(store.getState().layouts).toEqual(layouts);
      const before = buildSyncPayload(store.getState());
      const custom = { title: "温湿度", fields: ["climate"], note: "桌面" };
      store.setPageLayout("performance", custom);
      expect(new SkillStore(dir).getState().layouts.performance).toEqual(custom);
      expect(buildSyncPayload(store.getState())).toEqual(before);
      const mixed = loadLayouts({ performance: custom, skills: { ...custom, fields: ["hints"] } });
      expect(mixed.performance).toEqual(custom);
      expect(mixed.skills).toEqual(layouts.skills);
      // Legacy performance layouts containing removed "battery" field migrate cleanly.
      const legacyPerf = loadLayouts({ performance: { title: "时钟", note: "", fields: ["clock", "battery", "climate"] } });
      expect(legacyPerf.performance).toEqual({ title: "时钟", note: "", fields: ["clock", "climate"] });
      expect(parseLayout("performance", { title: "", note: "", fields: ["battery"] })).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects unknown keys, repeated rows, control codes, missing content and oversized labels", () => {
    const base = defaultLayout("skills");
    for (const bad of [null, [], {}, { fields: ["__proto__"] }, { fields: ["cpu"] }, { fields: ["index"] },
      { fields: ["summary", "summary"] }, { fields: [true] }, { title: "a".repeat(25) },
      { note: "b".repeat(49) }, { title: "a\nb" }]) {
      expect(parseLayout("skills", bad && !Array.isArray(bad) && Object.keys(bad).length
        ? { ...base, ...bad } : bad)).toBeNull();
    }
    expect(parseLayout("quotas", { ...base, fields: [] })).toBeNull();
    expect(parseLayout("terminal", { ...base, fields: [] })?.fields).toEqual([]);
  });

  it("renders every preview pixel as sent in the device frame, including live terminal repaints", async () => {
    const { app, dispose } = fixture();
    const link = new DisplayLink();
    try {
      await app.attachActiveLink(link, link.endpointLabel, link.deviceId);
      await app.terminal.feedOutput("hello 世界\r\n");
      for (const theme of ["ascii", "card"] as const) {
        await app.setTheme(theme);
        for (const page of DELIVERED_PAGES) {
          await app.setActivePage(page);
          const draft = { title: "自定义" + theme, note: "一行说明", fields: defaultLayout(page).fields.slice(0, 1) };
          const before = app.store.getState();
          const count = link.frames.length;
          const preview = app.renderCurrentPreview(page, draft);
          expect(link.frames.length).toBe(count);
          expect(app.store.getState()).toEqual(before);
          expect(Buffer.compare(preview.fb, app.renderCurrentPreview().fb)).not.toBe(0);
          const img = await loadImage(preview.png);
          expect([img.width, img.height]).toEqual([400, 300]);
          const ctx = createCanvas(400, 300).getContext("2d");
          ctx.drawImage(img, 0, 0);
          const fb = rgbaToSt7305(ctx.getImageData(0, 0, 400, 300).data);
          expect(fb.byteLength).toBe(ST7305_FRAME_BYTES);
          await app.setPageLayout(page, draft);
          expect(link.frames.length).toBeGreaterThan(count);
          expect(Buffer.compare(link.frames.at(-1)!, fb)).toBe(0);
          if (page === "terminal") {
            app.pumpTerminalFrame(true);
            expect(Buffer.compare(link.frames.at(-1)!, fb)).toBe(0);
          }
        }
      }
    } finally {
      await dispose();
    }
  });

  it("reflows selected fields, respects ordering and avoids swallowing terminal output while previewing", async () => {
    const { app, dispose } = fixture();
    try {
      const view = (page: "quotas" | "performance" | "skills", ...fields: string[]) =>
        app.renderCurrentPreview(page, { title: "", note: "", fields }).png;
      expect(view("quotas", "deepseek", "codex")).not.toEqual(view("quotas", "codex", "deepseek"));
      expect(view("performance", "ram", "cpu")).not.toEqual(view("performance", "cpu", "ram"));
      expect(view("skills", "command")).not.toEqual(view("skills", "summary"));
      await app.terminal.feedOutput("pending");
      app.renderCurrentPreview("terminal", defaultLayout("terminal"));
      expect(app.terminal.isDirty()).toBe(true);
    } finally {
      await dispose();
    }
  });

  it("shows board time by the minute with hidden sensors and restores live data on the skills footer", async () => {
    const { app, dispose } = fixture();
    const link = new DisplayLink();
    try {
      await app.attachActiveLink(link, link.endpointLabel, link.deviceId);
      const layout = { title: "桌面时钟", fields: ["clock"], note: "" };
      const clock = () => app.renderCurrentPreview("performance", layout).fb;
      const unknown = clock();
      const before = app.renderSkillPreview().fb;
      function report(time: string, temperature: number) {
        link.emit("telemetry", { rtc_valid: true, rtc_time: time, shtc3_valid: true, temp_c: temperature });
      }
      report("2026-12-24T09:41:02", 20);
      const frame = clock();
      expect(Buffer.compare(frame, unknown)).not.toBe(0);
      expect(Buffer.compare(before, app.renderSkillPreview().fb)).not.toBe(0);
      report("2026-12-24T09:41:59", 24);
      expect(Buffer.compare(frame, clock())).toBe(0);
      report("2026-12-24T09:42:01", 24);
      expect(Buffer.compare(frame, clock())).not.toBe(0);
    } finally {
      await dispose();
    }
  });

  it("authenticates drafts and changes, rejects bad layouts, and serves a matching multi-size icon", async () => {
    const { app, dispose } = fixture();
    const server = new LocalWebServer(app);
    const { url } = await server.listen(0);
    try {
      const icon = await fetch(url + "/favicon.ico");
      expect(icon.status).toBe(200);
      const ico = Buffer.from(await icon.arrayBuffer());
      expect(ico.equals(fs.readFileSync(DECK_ICON_PATH))).toBe(true);
      const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico[6 + i * 16] || 256);
      expect(sizes).toEqual(expect.arrayContaining([16, 20, 24, 32, 48, 256]));
      const login = await fetch(url + "/api/auth/exchange", { method: "POST", body: JSON.stringify({ token: server.bootstrapToken }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const { csrfToken } = await login.json() as { csrfToken: string };
      const headers = { cookie, "X-CSRF-Token": csrfToken, "Content-Type": "application/json" };
      const layout: PageLayout = { title: "我的面板", fields: ["network", "clock"], note: "<b>纯文字</b>" };
      const body = JSON.stringify({ page: "performance", layout });
      for (const [method, route] of [["PUT", "/api/layout"], ["POST", "/api/preview.png"]] as const) {
        expect((await fetch(url + route, { method, body })).status).toBe(401);
        expect((await fetch(url + route, { method, headers: { cookie }, body })).status).toBe(403);
        expect((await fetch(url + route, { method, headers, body: "{}" })).status).toBe(400);
        expect((await fetch(url + route, { method, headers, body: JSON.stringify({ page: "skills", layout }) })).status).toBe(400);
      }
      const before = app.store.getState();
      const draft = await fetch(url + "/api/preview.png", { method: "POST", body, headers });
      expect(draft.headers.get("content-type")).toBe("image/png");
      expect(app.store.getState()).toEqual(before);
      const saved = await fetch(url + "/api/layout", { method: "PUT", body, headers });
      expect(saved.status).toBe(200);
      expect(app.store.getState().layouts.performance).toEqual(layout);
      expect(app.store.getState().activePage).toBe("skills");
      const actual = await fetch(url + "/api/preview.png?page=performance", { headers });
      expect(Buffer.from(await draft.arrayBuffer()).equals(Buffer.from(await actual.arrayBuffer()))).toBe(true);
    } finally {
      await server.close();
      await dispose();
    }
  });
});
