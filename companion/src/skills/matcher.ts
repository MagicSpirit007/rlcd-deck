import { scanSkillsReadOnly, type DiscoveredSkill } from "./scanner.js";

export interface SkillMatchCandidate {
  uid: string;
  name: string;
  trigger: string;
  source: string;
  summary: string;
  filePath: string;
  optIn: boolean;
  score: number;
  reasons: string[];
}

interface IntentExpansionRule {
  pattern: RegExp;
  expansions: string[];
  label: string;
}

/**
 * Curated bilingual (ZH <-> EN) synonym & domain-intent rules so natural spoken Chinese
 * queries match English-only or mixed SKILL.md metadata accurately in <5 ms.
 */
const INTENT_EXPANSIONS: readonly IntentExpansionRule[] = [
  {
    pattern: /(去\s*ai\s*味|ai\s*味|说人话|改自然|更像人|润色|重写|改写|人类化|humaniz)/i,
    expansions: ["qu-ai-wei", "humanizer", "humanize", "remove-ai-flavor", "rewrite", "润色", "去ai味"],
    label: "中文去AI味与润色",
  },
  {
    pattern: /(股票|股市|美股|港股|a股|财报|估值|期权|行情|自选股|长桥|英伟达|nvda|tsla|aapl|股价|券商)/i,
    expansions: ["longbridge", "stock", "earnings", "derivatives", "options", "watchlist", "market", "sec"],
    label: "证券与行情分析",
  },
  {
    pattern: /(okx|欧易|永续|资金费率|持仓量|量化|回测|止损|止盈|杠杆|实盘|影子盘|nautilus|微结构)/i,
    expansions: ["okx-cex", "quant", "nautilus-trader", "microstructure", "exit-and-risk", "live-ops"],
    label: "加密与量化交易",
  },
  {
    pattern: /(视频|宣传片|短片|动画|动效|分镜|配音|字幕|剪辑|转场|lottie|3d|shader|webgl|webgpu)/i,
    expansions: ["hyperframes", "video-spec-builder", "media-use", "animation", "three", "lottie", "waapi", "typegpu"],
    label: "视频与动效制作",
  },
  {
    pattern: /(海报|横幅|banner|ppt|幻灯片|演示文稿|slide|logo|图标|品牌|界面|ui|网页设计|审美|重构页面|苹果风)/i,
    expansions: ["banner-design", "slides", "design", "hallmark", "ui-ux-pro-max", "ui-styling", "apple-design", "emil-design-eng", "brand"],
    label: "视觉与界面设计",
  },
  {
    pattern: /(推特|twitter|x\.com|推文|串文|长文|博主)/i,
    expansions: ["fxtwitter", "twitter", "x.com", "thread"],
    label: "X/Twitter内容抓取",
  },
  {
    pattern: /(浏览器|网页|打开网站|自动点击|爬虫|截图|devtools|cookie|性能|lcp|内存泄漏|无障碍|a11y)/i,
    expansions: ["ego-browser", "playwright-cli", "autoglm-browser-agent", "chrome-devtools", "web-perf", "cookie-debugging", "a11y-debugging", "memory-leak-debugging"],
    label: "浏览器自动化与调试",
  },
  {
    pattern: /(cloudflare|worker|workers|wrangler|d1|r2|kv|durable|turnstile|sandbox|边缘函数)/i,
    expansions: ["cloudflare", "workers", "wrangler", "cf-cli", "durable-objects", "sandbox", "turnstile-spin", "basin"],
    label: "Cloudflare开发",
  },
  {
    pattern: /(谷歌云盘|google\s*drive|gdrive|网盘|云盘)/i,
    expansions: ["gdrive", "drive", "google"],
    label: "Google Drive网盘",
  },
  {
    pattern: /(生信|蛋白|序列|基因|cds|bioinfo)/i,
    expansions: ["bioinfo-cds-analyze", "bioinfo", "cds", "蛋白"],
    label: "生物信息分析",
  },
  {
    pattern: /(桌面应用|控制软件|电脑界面|窗口点击|gui|电脑操作|computer\s*use)/i,
    expansions: ["cua-driver", "orca-computer-use", "gui", "desktop"],
    label: "原生桌面GUI控制",
  },
  {
    pattern: /(主题|壁纸|配色|桌宠|猫娘|棱镜)/i,
    expansions: ["theme", "hachimi", "prism-suite"],
    label: "桌面主题与桌宠",
  },
  {
    pattern: /(代码审查|review|code\s*review|评审)/i,
    expansions: ["open-code-review-delegate", "review"],
    label: "代码审查",
  },
  {
    pattern: /(定时任务|计划任务|每天提醒|cron|自动化调度)/i,
    expansions: ["automation", "schedule", "cron"],
    label: "定时自动化",
  },
];

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "your", "when", "use", "can", "help",
  "skill", "skills", "技能", "帮我", "帮忙", "一下", "一个", "我想", "我要", "有没有", "什么", "合适",
  "匹配", "推荐", "找找", "找到", "电脑", "里面", "能够", "可以", "需要", "怎么", "用来", "用来做",
]);

function extractAsciiTokens(text: string): string[] {
  const matches = text.toLowerCase().match(/[a-z0-9][a-z0-9._-]{1,}/g) ?? [];
  const out: string[] = [];
  for (const m of matches) {
    if (!STOP_WORDS.has(m)) out.push(m);
    if (m.includes("-") || m.includes("_")) {
      for (const part of m.split(/[-_]+/)) {
        if (part.length >= 2 && !STOP_WORDS.has(part)) out.push(part);
      }
    }
  }
  return out;
}

function extractCjkBigrams(text: string): string[] {
  const runs = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const out: string[] = [];
  for (const run of runs) {
    if (run.length <= 4 && !STOP_WORDS.has(run)) {
      out.push(run);
    }
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (!STOP_WORDS.has(bg)) out.push(bg);
    }
  }
  return out;
}

function dedupeStrings(arr: string[]): string[] {
  return [...new Set(arr)];
}

/**
 * Ranks all discovered skills across ~/.agents, ~/.pi, ~/.claude, ~/.codex, AGY plugins & custom dirs
 * against a free-form natural language description (Chinese or English).
 */
export function matchSkillsByQuery(
  skills: readonly DiscoveredSkill[],
  query: string,
  options?: { topK?: number; minScore?: number },
): SkillMatchCandidate[] {
  const cleanQuery = query.trim();
  if (!cleanQuery || skills.length === 0) return [];

  const qLower = cleanQuery.toLowerCase();
  const baseAscii = dedupeStrings(extractAsciiTokens(cleanQuery));
  const baseCjk = dedupeStrings(extractCjkBigrams(cleanQuery));

  const expandedTokens: string[] = [];
  const matchedIntents: string[] = [];
  for (const rule of INTENT_EXPANSIONS) {
    if (rule.pattern.test(cleanQuery)) {
      expandedTokens.push(...rule.expansions);
      matchedIntents.push(rule.label);
    }
  }
  const uniqueExpanded = dedupeStrings(expandedTokens);

  const topK = Math.max(1, Math.min(10, options?.topK ?? 3));
  const minScore = options?.minScore ?? 1.5;

  const scored: SkillMatchCandidate[] = [];

  // Deduplicate identically-named skills keeping preferred source order (agents > pi > claude > codex > agy)
  const sourceBonus = (src: string): number => {
    switch (src) {
      case "agents":
        return 0.6;
      case "pi":
        return 0.5;
      case "claude-skills":
      case "claude-commands":
        return 0.4;
      case "codex":
        return 0.35;
      case "custom":
        return 0.45;
      default:
        return 0.2;
    }
  };

  for (const sk of skills) {
    const nameLow = sk.name.toLowerCase();
    const trigLow = sk.trigger.toLowerCase();
    const descLow = sk.description.toLowerCase();
    const combined = `${nameLow} ${trigLow} ${descLow}`;

    let score = 0;
    const reasons: string[] = [];

    // 1. Direct name / trigger mention
    const explicitlyNamed =
      (nameLow.length >= 3 && qLower.includes(nameLow)) ||
      (trigLow.length >= 3 && qLower.includes(trigLow));

    if (explicitlyNamed) {
      score += 24;
      reasons.push("名称精准命中");
    }

    // 2. Direct ASCII token matches (use segment/word boundaries for short tokens <=3 chars so "ai" never matches "email"!)
    const nameSegs = new Set(nameLow.split(/[^a-z0-9]+/).filter(Boolean));
    const descWordMatches = (tok: string): boolean => {
      if (tok.length > 3) return descLow.includes(tok);
      const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(descLow);
    };
    let asciiHits = 0;
    for (const tok of baseAscii) {
      if (nameLow === tok || trigLow === tok) {
        score += 12;
        asciiHits += 1;
      } else if (nameSegs.has(tok) || (tok.length > 3 && (nameLow.includes(tok) || trigLow.includes(tok)))) {
        score += tok.length <= 3 ? 3.5 : 6;
        asciiHits += 1;
      } else if (descWordMatches(tok)) {
        score += tok.length <= 3 ? 1.5 : 2.5;
        asciiHits += 1;
      }
    }
    if (asciiHits > 0 && !explicitlyNamed) {
      reasons.push(`关键词命中(${asciiHits})`);
    }

    // 3. Direct CJK bigram matches
    let cjkHits = 0;
    for (const bg of baseCjk) {
      if (nameLow.includes(bg) || trigLow.includes(bg)) {
        score += 5;
        cjkHits += 1;
      } else if (descLow.includes(bg)) {
        score += 2.2;
        cjkHits += 1;
      }
    }
    if (cjkHits > 0) {
      reasons.push(`中文语义命中(${cjkHits})`);
    }

    // 4. Bilingual intent expansion matches
    let intentHits = 0;
    for (const exp of uniqueExpanded) {
      const expLow = exp.toLowerCase();
      if (nameLow === expLow || trigLow === expLow) {
        score += 14;
        intentHits += 1;
      } else if (nameLow.includes(expLow) || trigLow.includes(expLow)) {
        score += 7.5;
        intentHits += 1;
      } else if (combined.includes(expLow)) {
        score += 2.5;
        intentHits += 1;
      }
    }
    if (intentHits > 0 && matchedIntents.length > 0) {
      reasons.push(`场景匹配:${matchedIntents[0]}`);
    }

    if (score <= 0) continue;

    // 5. Explicit Opt-In guard: heavily penalize opt-in-only skills unless explicitly named by the user
    if (sk.optIn && !explicitlyNamed) {
      score *= 0.2;
      reasons.push("显式授权技能(需点名确认)");
    } else if (sk.optIn && explicitlyNamed) {
      reasons.push("显式授权技能");
    }

    score += sourceBonus(sk.source);

    if (score >= minScore) {
      scored.push({
        uid: sk.uid,
        name: sk.name,
        trigger: sk.trigger,
        source: sk.source,
        summary: sk.description,
        filePath: sk.filePath,
        optIn: sk.optIn,
        score: Number(score.toFixed(2)),
        reasons: dedupeStrings(reasons),
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  // Deduplicate duplicate skill names installed in both ~/.agents and ~/.gemini/config/plugins
  const deduped: SkillMatchCandidate[] = [];
  const seenNames = new Set<string>();
  for (const item of scored) {
    const key = item.name.toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    deduped.push(item);
    if (deduped.length >= topK) break;
  }

  return deduped;
}

/**
 * Cached cross-source skill catalog & semantic matcher backed by read-only scanner.ts.
 */
export class SkillMatcherService {
  private readonly getCustomDirs: () => string[];
  private readonly cacheTtlMs: number;
  private cachedSkills: DiscoveredSkill[] = [];
  private cachedAtMs = 0;

  constructor(options: { getCustomDirs: () => string[]; cacheTtlMs?: number }) {
    this.getCustomDirs = options.getCustomDirs;
    this.cacheTtlMs = Math.max(1000, options.cacheTtlMs ?? 30_000);
  }

  invalidate(): void {
    this.cachedAtMs = 0;
  }

  getCatalog(forceRefresh = false): DiscoveredSkill[] {
    const now = Date.now();
    if (!forceRefresh && this.cachedAtMs > 0 && now - this.cachedAtMs < this.cacheTtlMs) {
      return this.cachedSkills;
    }
    this.cachedSkills = scanSkillsReadOnly({ customDirs: this.getCustomDirs() });
    this.cachedAtMs = now;
    return this.cachedSkills;
  }

  match(query: string, topK = 3): {
    query: string;
    totalScanned: number;
    matches: SkillMatchCandidate[];
  } {
    const catalog = this.getCatalog(false);
    return {
      query,
      totalScanned: catalog.length,
      matches: matchSkillsByQuery(catalog, query, { topK }),
    };
  }
}
