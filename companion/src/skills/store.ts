import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { crc32IsoHdlc } from "../transport/protocol.js";
import { createCodexGroups, offlineSummary } from "./codex-commands.js";
import { loadLayouts, type PageLayout, type PageLayouts } from "../renderer/layout.js";
import type { CustomBalanceAdapterConfig, WorkPageId } from "../collectors/types.js";
import {
  createDefaultScreenControlSettings,
  createDefaultTerminalSettings,
  type TerminalSettings,
} from "../terminal/types.js";
import { resolveDefaultWorkspaceDir } from "../terminal/workspace.js";
import {
  DEFAULT_VOICE_INSTRUCTIONS,
  LEGACY_DEFAULT_VOICE_INSTRUCTIONS,
  LEGACY_DEFAULT_VOICE_INSTRUCTIONS_V2,
  createDefaultVoiceAgentSettings,
  createDefaultVoiceSettings,
  type VoiceSettings,
} from "../voice/types.js";
import { DEFAULT_MOSS_MCP_URL } from "../collectors/balances/moss-mcp.js";

export const SKILLS_SYNC_MAX_BYTES = 60 * 1024; // 60 KiB v1 ceiling (DEVELOPMENT_PLAN.md §4.4)
export const SKILLS_SCHEMA_VERSION = 1;
// PC-only. Removing or renaming a preset must survive a restart.
const COMMAND_PRESETS_VERSION = 2;
const AGY_COMMANDS_NAME = "AGY 常用命令";

export type ThemeId = "ascii" | "card";

export interface SkillItem {
  id: string;
  trigger: string;
  summary: string;
  source?: string;
  optIn?: boolean;
}

export interface SkillGroup {
  id: string;
  name: string;
  items: SkillItem[];
}

export interface SkillPosition {
  groupIndex: number;
  pageIndex: number;
}

export const ITEMS_PER_PAGE = 6;

export interface BoundDeviceState {
  deviceId: string;
  portHint?: string;
  model?: string;
  boundAt: string;
  confirmedVersion: number;
  confirmedCrc32: number;
  confirmedAt?: string;
  lastSyncError?: string;
}

export interface CompanionState {
  schema: number;
  theme: ThemeId;
  activePage: WorkPageId;
  layouts: PageLayouts;
  shtc3TempOffsetC: number;
  workspaceDir: string;
  terminal: TerminalSettings;
  voice: VoiceSettings;
  customBalances: CustomBalanceAdapterConfig[];
  mossMcpEndpoint: string;
  activeGroupIndex: number;
  activePageIndex: number;
  commandPresetsVersion: number;
  skillsVersion: number;
  savedAt: string;
  customScanDirs: string[];
  groups: SkillGroup[];
  boundDevice: BoundDeviceState | null;
}

/**
 * Compact wire payload synced to ESP32-S3 LittleFS (ONLY display fields, stable IDs, and order).
 */
export interface SyncManifestPayload {
  schema: number;
  version: number;
  groups: Array<{
    id: string;
    name: string;
    items: Array<{
      id: string;
      cmd: string;
      desc: string;
    }>;
  }>;
}

export function buildSyncPayload(state: Pick<CompanionState, "skillsVersion" | "groups">): {
  payload: SyncManifestPayload;
  jsonBytes: Uint8Array;
  crc32: number;
  exceedsLimit: boolean;
} {
  const payload: SyncManifestPayload = {
    schema: SKILLS_SCHEMA_VERSION,
    version: state.skillsVersion,
    groups: state.groups.map((g) => ({
      id: g.id,
      name: g.name,
      items: g.items.map((it) => ({
        id: it.id,
        cmd: it.trigger,
        desc: offlineSummary(it),
      })),
    })),
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
  const crc32 = crc32IsoHdlc(jsonBytes);
  return {
    payload,
    jsonBytes,
    crc32,
    exceedsLimit: jsonBytes.length > SKILLS_SYNC_MAX_BYTES,
  };
}

export function createDefaultState(): CompanionState {
  const workspaceDir = resolveDefaultWorkspaceDir();
  return {
    schema: SKILLS_SCHEMA_VERSION,
    theme: "ascii",
    activePage: "skills",
    layouts: loadLayouts(),
    shtc3TempOffsetC: 0,
    workspaceDir,
    terminal: {
      ...createDefaultTerminalSettings(),
      cwd: workspaceDir,
    },
    voice: createDefaultVoiceSettings(),
    customBalances: [],
    mossMcpEndpoint: DEFAULT_MOSS_MCP_URL,
    activeGroupIndex: 0,
    activePageIndex: 0,
    commandPresetsVersion: COMMAND_PRESETS_VERSION,
    skillsVersion: 1,
    savedAt: new Date().toISOString(),
    customScanDirs: [],
    groups: [
      ...createCodexGroups(),
      {
        id: "grp-quick",
        name: AGY_COMMANDS_NAME,
        items: [
          { id: "sk-1", trigger: "/plan", summary: "先制定分阶段方案，确认后再修改代码", source: "manual" },
          { id: "sk-2", trigger: "/boost", summary: "深度架构规划、多视角评审与严格验收", source: "manual" },
          { id: "sk-3", trigger: "/compact", summary: "压缩当前上下文，释放窗口配额", source: "manual" },
          { id: "sk-4", trigger: "/goal", summary: "长周期自主推进任务直至验收通过", source: "manual" },
          { id: "sk-5", trigger: "/learn", summary: "沉淀高频排查路径与环境配置", source: "manual" },
        ],
      },
    ],
    boundDevice: null,
  };
}

export class SkillStore {
  private readonly filePath: string;
  private state: CompanionState;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.filePath = path.join(dataDir, "state.json");
    this.state = this.loadFromDisk();
    this.upgradeCommandPresets();
  }

  private upgradeCommandPresets(): void {
    const state = this.state;
    const version = state.commandPresetsVersion;
    if (version >= COMMAND_PRESETS_VERSION) return;
    state.commandPresetsVersion = COMMAND_PRESETS_VERSION;

    // Keep existing indices (including the board's saved position) and all hand edits.
    const quick = state.groups.find((g) => g.id === "grp-quick");
    const presets = createCodexGroups();
    const main = presets[0]!;
    const saved = state.groups.find((g) => g.id === main.id);
    let changed = false;
    if (version === 0 && quick?.name === "常用命令") {
      quick.name = AGY_COMMANDS_NAME;
      changed = true;
    }
    if (saved) {
      // V1 shipped six entries. Don't restore first-page entries removed by the user.
      for (const item of main.items.slice(6)) {
        if (saved.items.some((it) => it.id === item.id || it.trigger === item.trigger)) continue;
        saved.items.push(item);
        changed = true;
      }
    }
    // A deleted Codex preset or a user-owned list with the same title stays untouched.
    if (saved || (version === 0 && quick && !state.groups.some((g) => g.name === main.name))) {
      for (const preset of presets) {
        if (state.groups.some((g) => g.id === preset.id || g.name === preset.name)) continue;
        state.groups.push(preset);
        changed = true;
      }
    }
    if (!changed) return;
    state.skillsVersion++;
    state.savedAt = new Date().toISOString();
    this.persistAtomic(state);
  }

  private loadFromDisk(): CompanionState {
    if (!fs.existsSync(this.filePath)) {
      const def = createDefaultState();
      this.persistAtomic(def);
      return def;
    }
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<CompanionState>;
      const def = createDefaultState();
      return {
        schema: SKILLS_SCHEMA_VERSION,
        theme: parsed.theme === "card" ? "card" : "ascii",
        layouts: loadLayouts(parsed.layouts),
        activePage:
          parsed.activePage === "quotas" ||
          parsed.activePage === "performance" ||
          parsed.activePage === "terminal"
            ? parsed.activePage
            : "skills",
        shtc3TempOffsetC:
          typeof parsed.shtc3TempOffsetC === "number" && Number.isFinite(parsed.shtc3TempOffsetC)
            ? Math.max(-15, Math.min(15, Number(parsed.shtc3TempOffsetC.toFixed(1))))
            : 0,
        workspaceDir: (() => {
          const fromTop = typeof parsed.workspaceDir === "string" && parsed.workspaceDir.trim()
            ? parsed.workspaceDir.trim()
            : "";
          const fromTerm = typeof parsed.terminal?.cwd === "string" && parsed.terminal.cwd.trim()
            ? parsed.terminal.cwd.trim()
            : "";
          return fromTop || fromTerm || def.workspaceDir;
        })(),
        terminal: (() => {
          const defTerm = createDefaultTerminalSettings();
          const wsDir =
            (typeof parsed.workspaceDir === "string" && parsed.workspaceDir.trim()) ||
            (typeof parsed.terminal?.cwd === "string" && parsed.terminal.cwd.trim()) ||
            def.workspaceDir;
          return {
            ...defTerm,
            ...(parsed.terminal ?? {}),
            cwd: wsDir,
            screenControl: {
              ...createDefaultScreenControlSettings(),
              ...(parsed.terminal?.screenControl ?? {}),
            },
          };
        })(),
        voice: (() => {
          const defVoice = createDefaultVoiceSettings();
          const rawVoice = (parsed.voice ?? {}) as Partial<VoiceSettings> & Record<string, unknown>;
          const { openaiModel: _om, openaiVoice: _ov, ...restVoice } = rawVoice;
          const isLegacyInst =
            rawVoice.instructions === LEGACY_DEFAULT_VOICE_INSTRUCTIONS ||
            rawVoice.instructions === LEGACY_DEFAULT_VOICE_INSTRUCTIONS_V2;
          return {
            ...defVoice,
            ...restVoice,
            provider: "moss" as const,
            instructions: isLegacyInst
              ? DEFAULT_VOICE_INSTRUCTIONS
              : (typeof rawVoice.instructions === "string"
                  ? rawVoice.instructions
                  : DEFAULT_VOICE_INSTRUCTIONS),
            kws: {
              ...defVoice.kws,
              ...(rawVoice.kws ?? {}),
            },
            agent: {
              ...createDefaultVoiceAgentSettings(),
              ...(rawVoice.agent ?? {}),
            },
          };
        })(),
        customBalances: Array.isArray(parsed.customBalances) ? parsed.customBalances : [],
        mossMcpEndpoint:
          typeof parsed.mossMcpEndpoint === "string" && parsed.mossMcpEndpoint.trim()
            ? parsed.mossMcpEndpoint.trim()
            : DEFAULT_MOSS_MCP_URL,
        activeGroupIndex: typeof parsed.activeGroupIndex === "number" ? parsed.activeGroupIndex : 0,
        activePageIndex: typeof parsed.activePageIndex === "number" ? parsed.activePageIndex : 0,
        commandPresetsVersion: typeof parsed.commandPresetsVersion === "number" ? parsed.commandPresetsVersion : 0,
        skillsVersion: typeof parsed.skillsVersion === "number" && parsed.skillsVersion >= 1 ? parsed.skillsVersion : 1,
        savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : def.savedAt,
        customScanDirs: Array.isArray(parsed.customScanDirs) ? parsed.customScanDirs.filter((x): x is string => typeof x === "string") : [],
        groups: Array.isArray(parsed.groups) ? parsed.groups : def.groups,
        boundDevice: parsed.boundDevice ?? null,
      };
    } catch {
      const backup = `${this.filePath}.corrupt-${Date.now()}`;
      try {
        fs.copyFileSync(this.filePath, backup);
      } catch {
        // ignore
      }
      const def = createDefaultState();
      this.persistAtomic(def);
      return def;
    }
  }

  private persistAtomic(next: CompanionState): void {
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  getState(): CompanionState {
    return structuredClone(this.state);
  }

  updateGroups(groups: SkillGroup[]): CompanionState {
    const sanitized: SkillGroup[] = groups.map((g, gi) => ({
      id: (g.id && g.id.trim()) || `grp-${crypto.randomBytes(3).toString("hex")}-${gi}`,
      name: (g.name ?? "").trim().slice(0, 32) || `分组 ${gi + 1}`,
      items: (Array.isArray(g.items) ? g.items : []).map((it, ii) => ({
        id: (it.id && it.id.trim()) || `sk-${crypto.randomBytes(3).toString("hex")}-${ii}`,
        trigger: (it.trigger ?? "").trim().slice(0, 48),
        summary: (it.summary ?? "").trim().slice(0, 120),
        source: it.source,
        optIn: Boolean(it.optIn),
      })),
    }));

    const activeId = this.state.groups[this.state.activeGroupIndex]?.id;
    const retained = sanitized.findIndex((group) => group.id === activeId);
    this.state.groups = sanitized;
    this.state.skillsVersion += 1;
    this.state.savedAt = new Date().toISOString();
    this.state.activeGroupIndex = Math.max(0, retained);
    const pages = Math.ceil((sanitized[retained]?.items.length ?? 0) / ITEMS_PER_PAGE);
    this.state.activePageIndex = Math.max(0, Math.min(this.state.activePageIndex, pages - 1));
    this.persistAtomic(this.state);
    return this.getState();
  }

  setTheme(theme: ThemeId): CompanionState {
    this.state.theme = theme;
    this.persistAtomic(this.state);
    return this.getState();
  }

  setPageLayout(page: WorkPageId, layout: PageLayout): void {
    const next = { ...this.state, layouts: { ...this.state.layouts, [page]: structuredClone(layout) } };
    this.persistAtomic(next);
    this.state = next;
  }

  toggleTheme(): CompanionState {
    return this.setTheme(this.state.theme === "ascii" ? "card" : "ascii");
  }

  setActivePage(page: WorkPageId, position?: SkillPosition): CompanionState {
    this.state.activePage = page;
    if (page === "skills" && position) {
      this.state.activeGroupIndex = position.groupIndex;
      this.state.activePageIndex = position.pageIndex;
    }
    this.persistAtomic(this.state);
    return this.getState();
  }

  setShtc3TempOffset(offsetC: number): CompanionState {
    const clamped = Number(Math.max(-15, Math.min(15, offsetC)).toFixed(1));
    this.state.shtc3TempOffsetC = clamped;
    this.persistAtomic(this.state);
    return this.getState();
  }

  setWorkspaceDir(dir: string): CompanionState {
    const clean = dir.trim();
    if (clean) {
      this.state.workspaceDir = clean;
      this.state.terminal.cwd = clean;
      this.persistAtomic(this.state);
    }
    return this.getState();
  }

  setTerminalSettings(terminal: TerminalSettings): CompanionState {
    this.state.terminal = structuredClone(terminal);
    if (terminal.cwd && terminal.cwd.trim()) {
      this.state.workspaceDir = terminal.cwd.trim();
    }
    this.persistAtomic(this.state);
    return this.getState();
  }

  setVoiceSettings(voice: VoiceSettings): CompanionState {
    this.state.voice = structuredClone(voice);
    this.persistAtomic(this.state);
    return this.getState();
  }

  setCustomBalances(configs: CustomBalanceAdapterConfig[]): CompanionState {
    this.state.customBalances = structuredClone(configs);
    this.persistAtomic(this.state);
    return this.getState();
  }

  setMossMcpEndpoint(url: string): CompanionState {
    if (url.trim()) {
      this.state.mossMcpEndpoint = url.trim();
      this.persistAtomic(this.state);
    }
    return this.getState();
  }

  setNavigation(groupIndex: number, pageIndex: number): CompanionState {
    const maxG = Math.max(0, this.state.groups.length - 1);
    this.state.activeGroupIndex = Math.max(0, Math.min(groupIndex, maxG));
    this.state.activePageIndex = Math.max(0, pageIndex);
    this.persistAtomic(this.state);
    return this.getState();
  }

  setCustomScanDirs(dirs: string[]): CompanionState {
    this.state.customScanDirs = dirs.map((d) => d.trim()).filter(Boolean);
    this.persistAtomic(this.state);
    return this.getState();
  }

  bindDevice(deviceId: string, portHint?: string, model?: string): CompanionState {
    const existing = this.state.boundDevice;
    const sameDevice = existing && existing.deviceId === deviceId;
    this.state.boundDevice = {
      deviceId,
      portHint,
      model,
      boundAt: sameDevice ? existing.boundAt : new Date().toISOString(),
      confirmedVersion: sameDevice ? existing.confirmedVersion : 0,
      confirmedCrc32: sameDevice ? existing.confirmedCrc32 : 0,
      confirmedAt: sameDevice ? existing.confirmedAt : undefined,
      lastSyncError: undefined,
    };
    this.persistAtomic(this.state);
    return this.getState();
  }

  unbindDevice(): CompanionState {
    this.state.boundDevice = null;
    this.persistAtomic(this.state);
    return this.getState();
  }

  markDeviceConfirmed(deviceId: string, version: number, crc32: number): CompanionState {
    if (this.state.boundDevice && this.state.boundDevice.deviceId === deviceId) {
      this.state.boundDevice.confirmedVersion = version;
      this.state.boundDevice.confirmedCrc32 = crc32;
      this.state.boundDevice.confirmedAt = new Date().toISOString();
      this.state.boundDevice.lastSyncError = undefined;
      this.persistAtomic(this.state);
    }
    return this.getState();
  }

  markDeviceSyncError(deviceId: string, errorMessage: string): CompanionState {
    if (this.state.boundDevice && this.state.boundDevice.deviceId === deviceId) {
      this.state.boundDevice.lastSyncError = errorMessage;
      this.persistAtomic(this.state);
    }
    return this.getState();
  }

  getSyncSummary() {
    const built = buildSyncPayload(this.state);
    const bound = this.state.boundDevice;
    const confirmed =
      bound !== null &&
      bound.confirmedVersion === this.state.skillsVersion &&
      bound.confirmedCrc32 === built.crc32;
    return {
      savedOnPcVersion: this.state.skillsVersion,
      savedAt: this.state.savedAt,
      payloadBytes: built.jsonBytes.length,
      maxBytes: SKILLS_SYNC_MAX_BYTES,
      exceedsLimit: built.exceedsLimit,
      crc32: built.crc32,
      pendingSync: bound !== null && !confirmed,
      deviceConfirmed: confirmed,
      deviceConfirmedVersion: bound?.confirmedVersion ?? 0,
      deviceConfirmedAt: bound?.confirmedAt ?? null,
      lastSyncError: bound?.lastSyncError ?? null,
    };
  }
}
