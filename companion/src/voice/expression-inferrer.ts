import type { RegisteredExpression } from "./types.js";

/**
 * Strictly face-with-eyes BotEmotionLVGL states safe for active speech display.
 * Never includes icon-morph overlays (such as "dictating", "thinking", "orbit", "alerting")
 * that shrink the face silhouette and hide both eyes.
 */
export const SPEAKING_FACE_EXPRESSIONS = [
  "happy",
  "laughing",
  "excited",
  "celebrate",
  "surprised",
  "curious",
  "confused",
  "proud",
  "playful",
  "shy",
  "sad",
  "angry",
  "suspicious",
  "scared",
  "drowsy",
  "listening",
] as const satisfies readonly RegisteredExpression[];

export type SpeakingFaceExpression = (typeof SPEAKING_FACE_EXPRESSIONS)[number];

interface ExpressionRule {
  expression: SpeakingFaceExpression;
  pattern: RegExp;
}

const CLAUSE_RULES: readonly ExpressionRule[] = [
  {
    expression: "laughing",
    pattern: /(哈哈|呵呵|嘻嘻|笑死|好笑|搞笑|逗乐|\bhaha\b|\blol\b|\blmao\b|\bhilarious\b|\bfunny\b)/i,
  },
  {
    expression: "celebrate",
    pattern: /(恭喜|祝贺|万岁|大功告成|搞定了|太赞了|太棒啦|圆满成功|庆祝|\bcongrats?\b|\bcongratulations\b|\bcelebrat)/i,
  },
  {
    expression: "surprised",
    pattern: /(哇|天哪|天啊|竟然|居然|真的吗|没想到|震惊|哎哟|哎呀呀|好家伙|不得了|\bwow\b|\bwhoa\b|\bseriously\b|\bunbelievable\b|\bsurpris)/i,
  },
  {
    expression: "angry",
    pattern: /(生气|气死|讨厌|可恶|太过分|受不了|严厉|哼！|\bangry\b|\bfurious\b|\bannoying\b)/i,
  },
  {
    expression: "scared",
    pattern: /(吓死|好吓人|害怕|好可怕|好慌|惊恐|吓一跳|\bscared\b|\bafraid\b|\bterrified\b|\byikes\b)/i,
  },
  {
    expression: "shy",
    pattern: /(不好意思|抱歉|对不起|过奖|害羞|惭愧|见笑了|谬赞|失礼|\bsorry\b|\bapologiz|\bmy bad\b|\bblush\b|\bshy\b)/i,
  },
  {
    expression: "sad",
    pattern: /(难过|伤心|遗憾|可惜|心疼|委屈|别灰心|辛苦了|真可惜|太惨|\bsad\b|\bunfortunat|\bpity\b|\bsigh\b)/i,
  },
  {
    expression: "confused",
    pattern: /(不太明白|没听清|听不太清|什么意思|搞不懂|好奇怪|奇怪|困惑|有点懵|疑惑|不太确定|不清楚|\bconfused\b|\bnot sure\b|\bweird\b|\bhuh\b|\bpuzzled\b)/i,
  },
  {
    expression: "suspicious",
    pattern: /(怀疑|不太对|不对劲|小心点|警惕|真的假的|确定吗|可疑|\bsuspicious\b|\bdoubt\b|\bskeptical\b)/i,
  },
  {
    expression: "drowsy",
    pattern: /(晚安|好困|困了|睡觉吧|打哈欠|好累|早点休息|\bgood night\b|\bsleepy\b|\btired\b|\bdrowsy\b)/i,
  },
  {
    expression: "excited",
    pattern: /(太棒|太好了|超赞|好厉害|厉害|绝了|冲呀|好期待|期待|兴奋|惊喜|好耶|太强了|太酷了|\bamazing\b|\bfantastic\b|\bawesome\b|\bexcited\b|\bbrilliant\b)/i,
  },
  {
    expression: "proud",
    pattern: /(放心|包在我身上|小意思|交给我|没问题|当然|必须的|小菜一碟|稳了|轻轻松松|妥妥的|\bproud\b|\bno problem\b|\bgot this\b|\beasy\b|\bpiece of cake\b)/i,
  },
  {
    expression: "playful",
    pattern: /(嘿嘿|略略|逗你|开玩笑|调皮|好嘞|瞧好|先看着|一个一个来|试试看|看我的|哼哼|\bplayful\b|\bkidding\b|\bjoking\b|\bhehe\b|\bwink\b|\bwatch this\b)/i,
  },
  {
    expression: "curious",
    pattern: /(咦|嗯？|吗？|呢？|么？|怎么|为什么|啥|哪个|哪里|想知道|猜猜|好奇|你觉得|要不要|是不是|\bcurious\b|\bwonder\b|\bwhy\b|\bhow about\b)/i,
  },
  {
    expression: "happy",
    pattern: /(你好|您好|早上好|中午好|晚上好|谢谢|感谢|开心|高兴|喜欢|欢迎|好的|明白|没关系|不错|可以|太客气|乐意|随时|\bhello\b|\bhi\b|\bthanks?\b|\bhappy\b|\bglad\b|\bgreat\b|\bgood\b|\bwelcome\b)/i,
  },
];

const NEUTRAL_SPEAKING_CYCLE: readonly SpeakingFaceExpression[] = [
  "happy",
  "curious",
  "playful",
  "proud",
];

function splitSentences(text: string): string[] {
  const cleaned = text.trim();
  if (!cleaned) return [];
  const matches = cleaned.match(/[^。！？!?；;\n]+[。！？!?；;\n]*/g);
  if (!matches) return [cleaned];
  return matches.map((s) => s.trim()).filter((s) => s.length > 0);
}

function matchRules(segment: string): SpeakingFaceExpression | null {
  for (const rule of CLAUSE_RULES) {
    if (rule.pattern.test(segment)) {
      return rule.expression;
    }
  }
  return null;
}

export interface InferSpeakingExpressionOptions {
  userText?: string;
  turnSeed?: number;
}

/**
 * Infers a face-with-eyes expression from streaming assistant speech text so the display
 * animates expressively even when the realtime model does not issue a `show_expression` tool call.
 */
export function inferSpeakingExpression(
  assistantText: string,
  options: InferSpeakingExpressionOptions = {},
): SpeakingFaceExpression {
  const seed = Math.max(0, Math.floor(options.turnSeed ?? 0));
  const sentences = splitSentences(assistantText);

  if (sentences.length === 0) {
    const user = (options.userText ?? "").trim();
    if (user) {
      if (/[？?]$/.test(user) || /(吗|呢|为什么|怎么|什么|谁|哪)/.test(user)) {
        return "curious";
      }
      const userMatched = matchRules(user);
      if (userMatched === "sad" || userMatched === "shy" || userMatched === "happy") {
        return userMatched;
      }
    }
    return "happy";
  }

  const latest = sentences[sentences.length - 1]!;
  // First check the latest sentence so multi-sentence replies transition cleanly mid-speech
  const latestMatch = matchRules(latest);
  if (latestMatch) return latestMatch;

  // If the latest sentence is still just a few streaming characters, check a short trailing window
  if (latest.length < 4 && sentences.length > 1) {
    const prev = sentences[sentences.length - 2]!;
    const prevMatch = matchRules(prev);
    if (prevMatch) return prevMatch;
  }

  // Punctuation cues on the active clause
  if (/[？?]\s*$/.test(latest)) return "curious";
  if (/[！!]\s*$/.test(latest)) return "excited";
  if (/(……|\.\.\.)\s*$/.test(latest)) return "confused";

  // Neutral multi-sentence speech: vary smoothly across friendly face states per sentence
  const idx = (sentences.length - 1 + seed) % NEUTRAL_SPEAKING_CYCLE.length;
  return NEUTRAL_SPEAKING_CYCLE[idx]!;
}
