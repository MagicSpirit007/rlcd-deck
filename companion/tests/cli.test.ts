import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/run.js";
import { cliCredential } from "../src/cli/protocol.js";
import { MemorySecretStore } from "../src/collectors/win32-native.js";
import { CompanionApp } from "../src/companion-app.js";
import { createDefaultState } from "../src/skills/store.js";
import type { DeviceLink } from "../src/transport/device-link.js";
import { LocalWebServer } from "../src/web/server.js";

class TestBoard extends EventEmitter implements DeviceLink {
  readonly transport = "usb";
  readonly linkId = "cli-test";
  readonly deviceId = "test-board";
  readonly helloAck = null;
  readonly endpointLabel = "test-usb";
  readonly calls: string[] = [];
  async sendCtrlRequest(data: Record<string, unknown>) {
    this.calls.push(String(data.type));
    return { ok: true };
  }
  async sendRawBytes() {}
  sendAudioDown() {}
  dropPendingAudioDown() {}
  async setMode() { return { ok: true }; }
  async close() {}
  sendDisplayFrame(fb: Uint8Array) {
    return { seq: 1, compressed: false, wireBytes: fb.length, payloadBytes: fb.length, written: Promise.resolve() };
  }
}

describe("rlcd command line against the local companion", () => {
  let app: CompanionApp;
  let web: LocalWebServer;
  let dir: string;
  let port: number;
  let url: string;
  let authorization: string;
  const read = (key: string) => app.secretStore.get(key);
  const cli = async (...args: string[]) => {
    const out = await runCli([...args, "--port", String(port), "--json"], read);
    const data = JSON.parse(out.text);
    expect(out.exitCode === 0, out.text).toBe(data.ok);
    expect(out.text).not.toContain(authorization.slice(7));
    return data;
  };
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-cli-"));
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ ...createDefaultState(), workspaceDir: dir }));
    app = new CompanionApp({ dataDir: dir, autoConnectBound: false, enableCollectors: false, secretStore: new MemorySecretStore() });
    web = new LocalWebServer(app);
    ({ port, url } = await web.listen(0));
    expect(web.enableCli()).toBe(true);
    authorization = "Bearer " + read(cliCredential(port));
  });
  afterEach(async () => {
    await web.close();
    expect(read(cliCredential(port))).toBeNull();
    await app.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps browser and CLI sessions separate, scoped and rotated", async () => {
    const api = (route: string, headers = { authorization }, method = "GET") => fetch(url + "/api/" + route, { headers, method });
    expect((await api("cli/state", { authorization: "Bearer bad" })).status).toBe(401);
    expect((await api("cli/state", { authorization, origin: url })).status).toBe(403);
    expect((await api("state")).status).toBe(403);
    expect((await api("session")).status).toBe(403);
    expect((await api("terminal/start", { authorization }, "POST")).status).toBe(403);
    expect((await api("credentials/deepseek", { authorization }, "POST")).status).toBe(403);
    const response = await api("cli/state");
    expect(response.headers.get("set-cookie")).toBeNull();
    const state = await response.json();
    expect(Object.keys(state)).toEqual(expect.arrayContaining(["groups", "version", "sync"]));
    expect(state).not.toHaveProperty("voice");
    expect(state).not.toHaveProperty("terminal");
    expect(state).not.toHaveProperty("workspaceDir");
    expect(web.enableCli()).toBe(true);
    expect((await api("cli/state")).status).toBe(401);
    expect((await cli("status")).ok).toBe(true);
  });

  it("gives usable help without a running server, rejects unsafe options and reports connection errors as JSON", async () => {
    const readNothing = () => null;
    expect((await runCli(["--help"], readNothing)).text).toContain("rlcd skills import");
    expect((await runCli(["status", "--json"], readNothing)).text).toContain("COMPANION_UNAVAILABLE");
    for (const argv of [["sync", "--port", "bad"], ["skills", "add", "--cmd", "a"],
      ["groups", "list", "--yes"], ["page", "skills", "--page", "0"], ["skills", "list", "--page", "2"],
      ["skills", "add", "--group", "codex", "--cmd", "/test", "--desc", "x".repeat(121)]]) {
      const out = await runCli([...argv, ...(argv.includes("--port") ? [] : ["--port", String(port)]), "--json"], read);
      expect(out.exitCode, out.text).toBe(2);
    }
    expect((await cli("groups", "remove", "codex")).error.code).toBe("CONFIRM_REQUIRED");
    expect((await cli("skills", "import", "no.json", "--replace")).error.code).toBe("CONFIRM_REQUIRED");
    expect((await cli("groups", "list")).groups[0]).toMatchObject({ id: "grp-codex", count: 18, pages: 3 });
    expect((await cli("skills", "list", "--group", "agy")).items).toHaveLength(5);
    expect((await cli("skills", "list", "--group", "codex", "--page", "2")).items[0].trigger).toBe("/plan");
  });

  it("checks capacity without any state write and edits / moves / removes items in the selected group", async () => {
    const stateFile = path.join(dir, "state.json");
    const before = fs.readFileSync(stateFile);
    const add = ["skills", "add", "--group", "codex", "--cmd", "$demo", "--desc", "中文示例", "--position", "1"];
    const plan = await cli(...add, "--dry-run");
    expect(plan).toMatchObject({ changed: true, dryRun: true, saved: false, version: 2, maxBytes: 61440 });
    expect(fs.readFileSync(stateFile)).toEqual(before);
    const saved = await cli(...add, "--if-version", "1");
    expect(saved).toMatchObject({ saved: true, previousVersion: 1, version: 2, payloadBytes: plan.payloadBytes });
    expect((await cli(...add)).error.code).toBe("DUPLICATE");
    expect((await cli("skills", "list", "--group", "Codex 常用命令")).items[0].id).toBe(saved.itemId);
    expect((await cli("skills", "edit", saved.itemId, "--group", "codex", "--desc", "修改", "--position", "8")).ok).toBe(true);
    expect((await cli("skills", "list", "--group", "codex", "--page", "2")).items[1].summary).toBe("修改");
    expect((await cli("skills", "remove", "$demo", "--group", "codex", "--yes")).ok).toBe(true);
    expect((await cli("skills", "list", "--group", "codex")).items).toHaveLength(18);
    expect((await cli("groups", "add", "测试组", "--id", "grp-test", "--position", "1")).groupId).toBe("grp-test");
    expect((await cli("status")).current.id).toBe("grp-codex");
    expect((await cli("groups", "rename", "test", "新测试组")).ok).toBe(true);
    expect((await cli("groups", "move", "test", "--position", "2")).ok).toBe(true);
    expect((await cli("groups", "list")).groups[1].name).toBe("新测试组");
    expect((await cli("groups", "remove", "test", "--yes")).ok).toBe(true);
  });

  it("refuses stale edits from the CLI or browser and never applies an old sync request", async () => {
    const original = app.getCliState();
    await cli("groups", "rename", "codex", "已修改");
    expect((await cli("groups", "add", "草稿", "--if-version", "1")).error.code).toBe("VERSION_CONFLICT");
    const body = JSON.stringify({ groups: original.groups, expectedVersion: original.version });
    const save = (headers: Record<string, string>) => fetch(url + "/api/groups", { method: "PUT", headers, body });
    expect((await save({ authorization })).status).toBe(409);
    const login = await fetch(url + "/api/auth/exchange", { method: "POST", body: JSON.stringify({ token: web.bootstrapToken }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const { csrfToken } = await login.json();
    expect((await save({ cookie, "x-csrf-token": csrfToken })).status).toBe(409);
    expect((await fetch(url + "/api/device/sync", { method: "POST", headers: { authorization }, body })).status).toBe(409);
    expect(app.getCliState().groups[0]!.name).toBe("已修改");
  });

  it("merges idempotently, supports scoped replacement and preserves the other groups", async () => {
    const file = path.join(dir, "命令.json");
    const backup = path.join(dir, "before.json");
    const original = app.getCliState().groups;
    expect(await cli("skills", "export", "-o", backup, "--dry-run")).toMatchObject({ ok: true, written: false });
    expect(fs.existsSync(backup)).toBe(false);
    expect((await cli("skills", "export", "-o", backup)).written).toBe(true);
    expect((await cli("skills", "export", "-o", backup)).error.code).toBe("FILE_EXISTS");
    fs.writeFileSync(file, "\uFEFF" + JSON.stringify([{ cmd: "/plan", desc: "自定义" }, { trigger: "$foo", summary: "说明" }]));
    const args = ["skills", "import", file, "--group", "codex"];
    expect((await cli(...args)).changed).toBe(true);
    const merged = app.getCliState().groups[0]!.items;
    expect(merged).toHaveLength(19);
    expect(merged[6]).toMatchObject({ summary: "自定义", source: "codex", id: original[0]!.items[6]!.id });
    expect((await cli(...args)).changed).toBe(false);
    expect((await cli(...args, "--replace", "--yes")).saved).toBe(true);
    expect(app.getCliState().groups[0]!.items).toHaveLength(2);
    expect(app.getCliState().groups.slice(1).map(g => g.name)).toEqual(original.slice(1).map(g => g.name));
    expect((await cli("skills", "import", backup, "--replace", "--yes")).saved).toBe(true);
    expect(app.getCliState().groups[0]!.items).toMatchObject(original[0]!.items);
    expect((await cli("skills", "import", backup)).changed).toBe(false);
  });

  it("detects duplicate or over-capacity imports before persistence", async () => {
    const file = path.join(dir, "invalid.json");
    const before = app.getCliState();
    const args = ["skills", "import", file, "--group", "agy"];
    fs.writeFileSync(file, JSON.stringify([{ cmd: "x", desc: "a" }, { cmd: "x", desc: "b" }]));
    expect((await cli(...args)).error.code).toBe("DUPLICATE");
    fs.writeFileSync(file, JSON.stringify(Array.from({ length: 220 }, (_, i) => ({ cmd: "/item" + i, desc: "测".repeat(110) }))));
    expect((await cli(...args, "--dry-run")).error.code).toBe("TOO_LARGE");
    expect((await cli(...args)).error.code).toBe("TOO_LARGE");
    expect(app.getCliState()).toEqual(before);
  });

  it("renders a requested page into a PNG without navigation, checks bounds and applies layout and theme separately", async () => {
    const output = path.join(dir, "screen.png");
    const args = ["preview", "--group", "codex", "--page", "2", "--output", output];
    const before = app.getCliState();
    expect((await cli(...args, "--dry-run")).written).toBe(false);
    expect(fs.existsSync(output)).toBe(false);
    expect(await cli(...args)).toMatchObject({ pageInfo: "2/3", pageNumber: 2, written: true });
    const preview = fs.readFileSync(output);
    expect(preview.subarray(1, 4).toString()).toBe("PNG");
    expect((await cli("page", "skills", "--group", "codex", "--page", "4")).ok).toBe(false);
    expect((await cli("page", "performance", "--dry-run")).ok).toBe(true);
    expect(app.getCliState()).toEqual(before);
    expect((await cli("page", "skills", "--group", "codex", "--page", "2")).ok).toBe(true);
    expect(app.renderCurrentPreview().png).toEqual(preview);
    expect((await cli("page", "quotas")).ok).toBe(true);
    expect((await cli("theme", "card")).ok).toBe(true);
    const layout = path.join(dir, "layout.json");
    fs.writeFileSync(layout, JSON.stringify({ title: "用量", fields: ["codex"], note: "" }));
    expect((await cli("layout", "set", "quotas", layout)).ok).toBe(true);
    expect((await cli("layout", "get", "quotas")).title).toBe("用量");
    expect(app.getCliState()).toMatchObject({ version: before.version, page: "quotas", theme: "card" });
  });

  it("separates PC edits, offline errors, dry-run and actual sync with board acknowledgement", async () => {
    expect((await cli("doctor")).canSync).toBe(false);
    expect((await cli("sync")).error.code).toBe("SYNC_FAILED");
    const board = new TestBoard();
    await app.attachActiveLink(board, board.endpointLabel, board.deviceId);
    await vi.waitFor(() => expect(app.getCliState().sync.deviceConfirmed).toBe(true));
    board.calls.length = 0;
    await cli("groups", "add", "测试");
    expect(await cli("sync", "--dry-run")).toMatchObject({ sent: false, canSync: true, pendingSync: true });
    expect(board.calls).not.toContain("skills_sync.begin");
    expect(await cli("sync")).toMatchObject({ ok: true, version: 2 });
    expect(board.calls).toContain("skills_sync.commit");
    expect((await cli("status")).sync.deviceConfirmed).toBe(true);
  });
});
