import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { parseFrontmatter, scanSkillsReadOnly } from "../src/skills/scanner.js";
import { SkillStore, buildSyncPayload, createDefaultState, SKILLS_SYNC_MAX_BYTES } from "../src/skills/store.js";
import { getOfflineGlyphSet } from "../src/skills/offline-glyphs.js";
import { ITEMS_PER_PAGE, renderSkillPage } from "../src/renderer/themes.js";
import { ST7305_FRAME_BYTES, packbitsEncode, packbitsDecode } from "../src/transport/protocol.js";

const tmpDirs: string[] = [];
function makeTempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rlcd-deck-test-"));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Skill read-only scanner", () => {
  it("extracts YAML frontmatter, detects EXPLICIT OPT-IN, and preserves duplicate names across sources", () => {
    const fakeHome = makeTempDir();
    const s1Dir = path.join(fakeHome, ".agents", "skills", "audit-tool");
    const s2Dir = path.join(fakeHome, ".codex", "skills", "audit-tool");
    const cmdDir = path.join(fakeHome, ".claude", "commands");
    fs.mkdirSync(s1Dir, { recursive: true });
    fs.mkdirSync(s2Dir, { recursive: true });
    fs.mkdirSync(cmdDir, { recursive: true });

    fs.writeFileSync(
      path.join(s1Dir, "SKILL.md"),
      `---\nname: audit-tool\ndescription: EXPLICIT OPT-IN ONLY: <script>alert(1)</script> 审阅量化策略\n---\n# Body\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(s2Dir, "SKILL.md"),
      `---\nname: audit-tool\ndescription: >\n  第二来源同名技能\n  多行描述\n---\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(cmdDir, "deploy.md"),
      `---\ndescription: 部署当前版本到测试环境\n---\n# Deploy\n`,
      "utf8",
    );

    const found = scanSkillsReadOnly({ homeDir: fakeHome });
    expect(found).toHaveLength(3);
    const audits = found.filter((s) => s.name === "audit-tool");
    expect(audits).toHaveLength(2);
    expect(audits.map((a) => a.source).sort()).toEqual(["agents", "codex"]);
    expect(audits.find((a) => a.source === "agents")?.optIn).toBe(true);
    expect(audits.find((a) => a.source === "codex")?.description).toBe("第二来源同名技能 多行描述");

    const deploy = found.find((s) => s.trigger === "/deploy");
    expect(deploy).toBeDefined();
    expect(deploy!.source).toBe("claude-commands");
  });

  it("parses frontmatter safely on malformed or BOM files", () => {
    const fm = parseFrontmatter("\uFEFF---\nname: \"hello\"\ndescription: 'world'\n---\nbody");
    expect(fm.name).toBe("hello");
    expect(fm.description).toBe("world");
    expect(parseFrontmatter("no frontmatter here")).toEqual({});
  });
});

describe("SkillStore & sync payload", () => {
  it("renders all 14 Codex pages and AGY in both styles, including long offline triggers", () => {
    const state = createDefaultState();
    const { payload, exceedsLimit } = buildSyncPayload(state);
    expect(exceedsLimit).toBe(false);
    expect(payload.groups.map((g) => [g.name, g.items.length])).toEqual([
      ["Codex 常用命令", 18], ["Codex 桌面端", 12], ["Codex 技能与扩展", 12],
      ["Codex CLI 会话", 24], ["Codex CLI 设置", 18], ["AGY 常用命令", 5],
    ]);
    expect(payload.groups[0]!.items.slice(0, ITEMS_PER_PAGE).map((it) => it.cmd)).toEqual([
      "/init", "/review", "/fork", "/side", "/status", "$imagegen",
    ]);
    expect(payload.groups.at(-1)!.items.map((it) => it.cmd)).toEqual([
      "/plan", "/boost", "/compact", "/goal", "/learn",
    ]);
    const codex = payload.groups.slice(0, -1).flatMap((g) => g.items);
    const triggers = codex.map((it) => it.cmd);
    expect(new Set(triggers).size).toBe(84);
    expect(triggers.filter((t) => /^\/[a-z-]+$/.test(t))).toHaveLength(73);
    expect(triggers).toEqual(expect.arrayContaining([
      "/goal pause", "/goal resume", "/mcp login", "$openai-docs", "$skill-creator", "$skill-installer",
    ]));
    for (const it of codex) {
      expect(Buffer.byteLength(it.cmd)).toBeLessThan(52);
      expect(Buffer.byteLength(it.desc)).toBeLessThan(128);
    }
    for (const cmd of ["/cloud-environment", "$skill-installer", "/mcp verbose",
      "/experimental", "/setup-default-sandbox", "/debug-config"]) {
      expect(codex.find((it) => it.cmd === cmd)?.desc.split("\n")[1]).toBe(cmd);
    }
    const ids = payload.groups.flatMap((g) => g.items.map((it) => it.id));
    expect(new Set(ids).size).toBe(ids.length);
    for (const theme of ["ascii", "card"] as const) {
      for (const [activeGroupIndex, group] of state.groups.entries()) {
        const pageCount = Math.ceil(group.items.length / ITEMS_PER_PAGE);
        for (let activePageIndex = 0; activePageIndex < pageCount; activePageIndex++) {
          const view = renderSkillPage(
            { ...state, activeGroupIndex, activePageIndex, theme },
            { connected: true },
            getOfflineGlyphSet(),
          );
          expect(view).toMatchObject({
            groupName: group.name, pageIndex: activePageIndex, pageCount, truncatedIds: [], missingOfflineChars: [],
          });
        }
      }
    }
  });

  it("upgrades a customized quick list once without disturbing selection, IDs or the last board ACK", () => {
    const dir = makeTempDir();
    const { commandPresetsVersion, ...legacy } = createDefaultState();
    const quick = { id: "grp-quick", name: "常用命令", items: [
      { id: "sk-2", trigger: "/boost", summary: "自定义简介", source: "manual" },
      { id: "mine", trigger: "agents-sdk", summary: "手工添加", optIn: true },
    ] };
    const custom = { id: "custom", name: "板端工具", items: [] };
    const old = { ...legacy, groups: [quick, custom], activeGroupIndex: 1, skillsVersion: 7,
      boundDevice: { deviceId: "board", boundAt: "then", confirmedVersion: 7, confirmedCrc32: 123 } };
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(old));
    const store = new SkillStore(dir);
    const upgraded = store.getState();
    expect(upgraded.groups).toEqual([{ ...quick, name: "AGY 常用命令" }, custom, ...legacy.groups.slice(0, -1)]);
    expect(upgraded.activeGroupIndex).toBe(1);
    expect(upgraded.boundDevice).toEqual(old.boundDevice);
    expect(store.getSyncSummary()).toMatchObject({ savedOnPcVersion: 8, pendingSync: true });
    expect(new SkillStore(dir).getState()).toEqual(upgraded);

    // Even if the user restores the exact old group name, deletion is intentional.
    const saved = store.updateGroups([quick, custom]);
    expect(new SkillStore(dir).getState()).toEqual(saved);
  });

  it("expands the six-item release without overwriting edits or restoring deleted commands and groups", () => {
    const dir = makeTempDir();
    const state = createDefaultState();
    const first = state.groups[0]!;
    const agy = state.groups.at(-1)!;
    const customItems = [
      { ...first.items[1]!, summary: "保留手改" }, first.items[0]!,
      { id: "my-plan", trigger: "/plan", summary: "我的计划" },
    ];
    state.groups = [agy, { ...first, name: "我的 Codex", items: customItems }];
    state.commandPresetsVersion = 1;
    state.skillsVersion = 8;
    state.activeGroupIndex = 1;
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
    const expanded = new SkillStore(dir).getState();
    expect(expanded).toMatchObject({ activeGroupIndex: 1, skillsVersion: 9, commandPresetsVersion: 2 });
    expect(expanded.groups).toHaveLength(6);
    expect(expanded.groups[0]).toEqual(agy);
    expect(expanded.groups[1]!.name).toBe("我的 Codex");
    expect(expanded.groups[1]!.items).toEqual([...customItems, ...first.items.slice(7)]);
    expect(new SkillStore(dir).getState()).toEqual(expanded);

    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ ...state, groups: [agy] }));
    expect(new SkillStore(dir).getState()).toMatchObject({ groups: [agy], skillsVersion: 8 });
  });

  it("leaves a renamed quick group, an existing Codex list and an intentionally empty list alone", () => {
    const { commandPresetsVersion, ...legacy } = createDefaultState();
    const custom = [{ id: "grp-quick", name: "我的工作流", items: [] },
      { id: "mine", name: "Codex 常用命令", items: [{ id: "mine-1", trigger: "/plan", summary: "计划" }] }];
    for (const groups of [custom, []]) {
      const dir = makeTempDir();
      fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ ...legacy, groups, skillsVersion: 9 }));
      expect(new SkillStore(dir).getState()).toMatchObject({ groups, skillsVersion: 9 });
    }
  });

  it("persists state atomically, increments version, and tracks confirmed vs pending sync", () => {
    const dir = makeTempDir();
    const store = new SkillStore(dir);
    store.bindDevice("rlcd-aabbccddeeff", "COM3", "ESP32-S3-RLCD-4.2");

    const updated = store.updateGroups([
      {
        id: "g1",
        name: "开发工作流",
        items: [
          { id: "i1", trigger: "/plan", summary: "分阶段规划与评审" },
          { id: "i2", trigger: "/test", summary: "运行全量单元测试" },
        ],
      },
      {
        id: "g2",
        name: "运维速查",
        items: [{ id: "i3", trigger: "idf.py flash", summary: "烧录并复位开发板" }],
      },
    ]);

    const built = buildSyncPayload(updated);
    expect(built.exceedsLimit).toBe(false);
    expect(built.jsonBytes.length).toBeLessThan(SKILLS_SYNC_MAX_BYTES);

    // Pending before board confirms
    expect(store.getSyncSummary().pendingSync).toBe(true);
    expect(store.getSyncSummary().deviceConfirmed).toBe(false);

    // Confirmed after ACK
    store.markDeviceConfirmed("rlcd-aabbccddeeff", updated.skillsVersion, built.crc32);
    expect(store.getSyncSummary().pendingSync).toBe(false);
    expect(store.getSyncSummary().deviceConfirmed).toBe(true);

    // Reload from disk preserves everything
    const reloaded = new SkillStore(dir);
    expect(reloaded.getState().groups).toHaveLength(2);
    expect(reloaded.getSyncSummary().deviceConfirmed).toBe(true);
  });
});

describe("Dual-theme 400x300 renderer", () => {
  it("renders ASCII and Card themes cleanly, detects truncation & missing offline chars, and PackBits round-trips", () => {
    const dir = makeTempDir();
    const store = new SkillStore(dir);
    store.updateGroups([
      {
        id: "g1",
        name: "中文测试组",
        items: [
          { id: "ok1", trigger: "/plan", summary: "正常长度说明" },
          {
            id: "long1",
            trigger: "/super-long-command-name-that-will-truncate-easily",
            summary: "这是一条非常非常非常非常非常非常非常非常非常非常长的中文简介用来触发截断检测",
          },
          { id: "rare1", trigger: "/rare", summary: "生僻字测试：龘靐" },
        ],
      },
    ]);

    const supported = new Set(["中", "文", "测", "试", "组", "正", "常", "长", "度", "说", "明"]);
    for (const theme of ["ascii", "card"] as const) {
      store.setTheme(theme);
      const rendered = renderSkillPage(
        store.getState(),
        { connected: true, tempText: "25.8°C" },
        supported,
      );
      expect(rendered.fb.length).toBe(ST7305_FRAME_BYTES);
      expect(rendered.png.length).toBeGreaterThan(500);
      expect(rendered.truncatedIds).toContain("long1");
      expect(rendered.missingOfflineChars).toContain("龘");
      expect(rendered.missingOfflineChars).toContain("靐");

      const packed = packbitsEncode(rendered.fb);
      expect(packed.length).toBeLessThan(ST7305_FRAME_BYTES);
      expect(packbitsDecode(packed, ST7305_FRAME_BYTES)).toEqual(rendered.fb);
    }
  });
});
