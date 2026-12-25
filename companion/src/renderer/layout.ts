import { DELIVERED_PAGES, type WorkPageId } from "../collectors/types.js";

// Shared by the editor, the file loader and both the live and preview render paths.
// Order is significant for quota rows and the four performance meters.
export const PAGE_CATALOG = {
  skills: {
    title: "技能速查",
    fields: {
      command: "触发词", summary: "中文简介", index: "行号", telemetry: "环境温度", hints: "按键提示",
    },
    required: ["command", "summary"],
    sortable: [],
  },
  quotas: {
    title: "用量与余额",
    fields: {
      codex: "Codex 额度", agy: "AGY 额度", agents: "工具运行状态",
      deepseek: "DeepSeek 余额", moss: "MOSS 用量与 MCP", custom: "自定义余额",
    },
    required: [],
    sortable: ["codex", "agy", "agents", "deepseek", "moss", "custom"],
  },
  performance: {
    title: "性能与环境",
    fields: {
      cpu: "处理器", ram: "内存", gpu: "显卡", disk: "磁盘", network: "网络速率与趋势",
      climate: "温度与湿度", clock: "板载时钟",
    },
    required: [],
    sortable: ["cpu", "ram", "gpu", "disk"],
  },
  terminal: {
    title: "终端",
    fields: {
      profile: "终端类型", mode: "缓冲区与回滚位置", hints: "右键提示", link: "连接状态",
    },
    required: [],
    sortable: [],
  },
} satisfies Record<WorkPageId, {
  title: string;
  fields: Record<string, string>;
  required: string[];
  sortable: string[];
}>;

export interface PageLayout {
  title: string;
  note: string;
  fields: string[];
}

export type PageLayouts = Record<WorkPageId, PageLayout>;

export function isWorkPage(value: unknown): value is WorkPageId {
  return DELIVERED_PAGES.includes(value as WorkPageId);
}

export function defaultLayout(page: WorkPageId): PageLayout {
  return { title: "", note: "", fields: Object.keys(PAGE_CATALOG[page].fields) };
}

export function parseLayout(page: WorkPageId, raw: unknown): PageLayout | null {
  if (!raw || typeof raw !== "object") return null;
  const { title, note, fields } = raw as Partial<PageLayout>;
  if (typeof title !== "string" || title.length > 24 || typeof note !== "string" || note.length > 48 ||
      /[\x00-\x1f\x7f]/.test(title + note) || !Array.isArray(fields)) return null;
  const spec = PAGE_CATALOG[page];
  if (fields.length > Object.keys(spec.fields).length ||
      fields.some((key) => typeof key !== "string" || !Object.hasOwn(spec.fields, key)) ||
      new Set(fields).size !== fields.length ||
      (page !== "terminal" && fields.length === 0) ||
      (spec.required.length && !spec.required.some((key) => fields.includes(key)))) return null;
  return { title: title.trim(), note: note.trim(), fields: [...fields] };
}

export function loadLayouts(raw?: Partial<PageLayouts>): PageLayouts {
  return Object.fromEntries(DELIVERED_PAGES.map((page) => {
    let candidate = raw?.[page];
    // Migrate legacy saves created before battery telemetry was removed from pure-USB builds.
    if (page === "performance" && candidate && typeof candidate === "object" && Array.isArray(candidate.fields) && candidate.fields.includes("battery")) {
      const migratedFields = candidate.fields.filter((key) => key !== "battery");
      candidate = { ...candidate, fields: migratedFields };
    }
    return [page, parseLayout(page, candidate) ?? defaultLayout(page)];
  })) as PageLayouts;
}
