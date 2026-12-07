import { searchByBooleanQuery, toBooleanQuery } from "./keyword";
import type { KeywordHit } from "./keyword";
import type { RetrievalFilters } from "./filters";

/**
 * 判断查询是否为「字面型」：包含型号、错误码、人名、代码标识符、引号短语这类
 * 向量检索容易抓不住的精确文本片段。这类查询在个人知识库里很常见，应该优先
 * 走关键词路（或混合检索），而不是只靠向量语义召回。
 *
 * 判定要克制：普通中英文自然语句不应该命中，否则每条问题都要多打一次 MySQL，
 * 却换不回任何精度。
 */
const IDENTIFIER = /(?:[A-Za-z0-9]+(?:[._/:-][A-Za-z0-9]+)+)|(?:[A-Za-z]+[-_]?\d+[A-Za-z0-9]*)/g; // bge-m3、api/chat、user_id、GPT4
const CAMEL_CASE = /[a-z][A-Z][a-z]/g;                        // useEffect、myVar
const ERROR_CODE = /[A-Z]{2,}-\d+/g;                          // ERR-404 之类
const VERSION = /v?\d+(?:\.\d+){1,3}/g;                       // 1.2.3、v2.0
const QUOTED_PHRASE = /["“”'「」『』《》][^"“”'「」『』《》]{2,}["“”'「」『』《》]/g; // 引号/书名号内的精确片段

// 这些正则带 g 标记（提取时要用 matchAll），所以每次判定前必须先把 lastIndex 归零，
// 否则同一个正则第二次调用会从上次的位置继续找，结果随机丢命中
const hit = (pattern: RegExp, text: string): boolean => {
  pattern.lastIndex = 0;
  return pattern.test(text);
};
const allMatches = (pattern: RegExp, text: string) => {
  pattern.lastIndex = 0;
  return text.matchAll(pattern);
};

export const isLiteralQuery = (query: string): boolean => {
  const trimmed = query.trim();
  if (!trimmed) return false;
  return (
    hit(IDENTIFIER, trimmed) ||
    hit(CAMEL_CASE, trimmed) ||
    hit(ERROR_CODE, trimmed) ||
    hit(VERSION, trimmed) ||
    hit(QUOTED_PHRASE, trimmed)
  );
};

/**
 * 把检索串拆成「必须命中的短语」与「宽松自然语言」两部分：
 * - 引号/书名号内的片段 → 作为短语必须命中（+"原短语"）
 * - 错误码 / 版本号 / 标识符 → 同样作为短语必须命中。这里必须加引号：
 *   布尔模式下没加引号的 `bge-m3` 会被解析成「必须含 bge」且「排除 m3」，
 *   正好把要查的词排掉。
 * - 其余自然语言部分 → 保持宽松（OR），避免整句 AND 导致零命中
 */
export const buildLiteralQuery = (query: string): string => {
  const parts: string[] = [];
  const seen = new Set<string>();
  let rest = query;

  const addPhrase = (phrase: string) => {
    const cleaned = escapeBoolean(phrase);
    // ngram 按 2 字切分，单字短语永远匹配不上，直接丢掉
    if (cleaned.length < 2 || seen.has(cleaned)) return;
    seen.add(cleaned);
    parts.push(`+"${cleaned}"`);
  };
  const take = (pattern: RegExp) => {
    for (const m of allMatches(pattern, rest)) {
      addPhrase(m[0]);
      rest = rest.split(m[0]).join(" ");
    }
  };

  // 先提长的、结构明确的片段，再从剩余文本里提标识符，避免被前缀规则切碎
  for (const m of allMatches(QUOTED_PHRASE, query)) {
    addPhrase(m[0].slice(1, -1));
    rest = rest.split(m[0]).join(" ");
  }
  take(ERROR_CODE);
  take(VERSION);
  take(IDENTIFIER);

  // 剩下的自然语言部分去掉布尔运算符，保留宽松词
  const loose = toBooleanQuery(rest);
  if (loose) parts.push(loose);

  return parts.filter(Boolean).join(" ");
};

// BOOLEAN MODE 的运算符要转义，避免用户输入里的特殊字符破坏查询语法
const escapeBoolean = (s: string) => s.replace(/[+<>()~*\"@\\]/g, " ").replace(/\s+/g, " ").trim();

export const searchLiteralChunks = async (
  query: string,
  options: { knowledgeBaseIds?: number[]; limit?: number; filters?: RetrievalFilters } = {},
): Promise<KeywordHit[]> => searchByBooleanQuery(buildLiteralQuery(query), options);


export type RouteDecision = {
  /** dense / keyword / both：本次检索实际走哪一路 */
  route: "dense" | "keyword" | "both";
  /** 命中字面型规则的原因，用于诊断日志 */
  routeReason: string;
  /** 字面型查询构造出的布尔查询串（供 keyword 路复用，避免重复构造） */
  literalQuery: string;
};

/**
 * 决定本次检索走哪一路：
 * - 强制 "hybrid"：两路都跑（字面型查询即使在全局关闭混合检索时也要两路都跑）
 * - 强制 "dense"：只跑向量
 * - "auto"：查询为字面型时两路都跑；其余按全局配置
 */
export const decideRoute = (
  query: string,
  configRoute: "auto" | "dense" | "hybrid",
  hybridEnabled: boolean,
): RouteDecision => {
  const literal = isLiteralQuery(query);
  const literalQuery = buildLiteralQuery(query);

  if (configRoute === "hybrid") {
    return { route: "both", routeReason: "forced-hybrid", literalQuery };
  }
  if (configRoute === "dense") {
    return { route: "dense", routeReason: "forced-dense", literalQuery };
  }
  // auto
  if (literal) {
    return { route: "both", routeReason: "literal-query", literalQuery };
  }
  return { route: hybridEnabled ? "both" : "dense", routeReason: "global-config", literalQuery };
};