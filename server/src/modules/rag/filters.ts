import {
  DOC_TYPES,
  dateToInt,
  normalizeTag,
  parseDateRange,
  parseDocType,
  parseTags,
} from "../document/metadata";

/**
 * 检索范围过滤：标签、资料类型、生效日期区间。
 *
 * 语义刻意保持简单，界面上能一句话说清：
 * - tags：命中**任意一个**标签即可（多选是「或」，不是「与」）；
 * - docTypes：命中任意一个类型即可；
 * - from / to：生效日期闭区间，写 `2026-01-01` ~ `2026-03-31` 就是第一季度。
 *
 * 过滤条件必须同时下推到 Qdrant（向量召回）和 MySQL（关键词召回），否则两路结果
 * 不一致：关键词路会把范围外的分块捞回来。
 */
export type RetrievalFilters = {
  tags?: string[];
  docTypes?: string[];
  from?: string | null;
  to?: string | null;
};

export const hasFilters = (filters: RetrievalFilters | undefined): boolean =>
  Boolean(
    filters &&
      ((filters.tags?.length ?? 0) > 0 ||
        (filters.docTypes?.length ?? 0) > 0 ||
        filters.from ||
        filters.to),
  );

// 筛选按钮上显示的数字：标签、类型、时间范围各算一项
export const activeFilterCount = (filters: RetrievalFilters | undefined): number =>
  filters
    ? [filters.tags?.length, filters.docTypes?.length, filters.from || filters.to].filter(Boolean).length
    : 0;

/**
 * 解析请求里的 filters：不传 / null 表示不过滤；结构不对返回 "invalid"。
 * 空数组视为「没有这一项」，方便前端把「清空选择」和「不传」当成同一件事。
 */
export const parseRetrievalFilters = (
  value: unknown,
): RetrievalFilters | "invalid" | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) return "invalid";
  const body = value as Record<string, unknown>;
  const filters: RetrievalFilters = {};

  if (body.tags !== undefined) {
    const tags = parseTags(body.tags);
    if (tags === "invalid") return "invalid";
    // 大小写和空白归一化交给 normalizeTag，去掉空项
    const cleaned = tags.map(normalizeTag).filter(Boolean);
    if (cleaned.length > 0) filters.tags = cleaned;
  }

  if (body.docTypes !== undefined) {
    if (!Array.isArray(body.docTypes) || body.docTypes.length > DOC_TYPES.length) return "invalid";
    const types: string[] = [];
    for (const item of body.docTypes) {
      const type = parseDocType(item);
      if (type === "invalid" || type === null) return "invalid";
      if (!types.includes(type)) types.push(type);
    }
    if (types.length > 0) filters.docTypes = types;
  }

  if (body.from !== undefined || body.to !== undefined) {
    const range = parseDateRange(body.from, body.to);
    if (range === "invalid") return "invalid";
    if (range.from) filters.from = range.from;
    if (range.to) filters.to = range.to;
  }

  return filters;
};

/**
 * 转成 Qdrant 的过滤条件，拼在 user_id / knowledge_base_id 之后。
 * payload 里没有对应字段的分块（老文档、没设置过元数据的文档）不会命中过滤条件，
 * 这是刻意的：用户说「只看财报」时，不该把没标过的资料混进来。
 */
export const qdrantFilterConditions = (filters: RetrievalFilters | undefined): object[] => {
  if (!filters) return [];
  const conditions: object[] = [];
  if (filters.tags && filters.tags.length > 0) {
    conditions.push({ key: "tags", match: { any: filters.tags } });
  }
  if (filters.docTypes && filters.docTypes.length > 0) {
    conditions.push({ key: "doc_type", match: { any: filters.docTypes } });
  }
  if (filters.from) conditions.push({ key: "effective_at", range: { gte: dateToInt(filters.from) } });
  if (filters.to) conditions.push({ key: "effective_at", range: { lte: dateToInt(filters.to) } });
  return conditions;
};

/**
 * 关键词路的 SQL 条件（表别名约定为 d = documents）。
 *
 * 注意 tags 是 JSON 数组：`JSON_OVERLAPS(d.tags, CAST(? AS JSON))` 正好表达「任一命中」，
 * 而且 d.tags 为 NULL 时结果是 NULL，天然被排除，不用额外判空。
 */
export const sqlFilterConditions = (
  filters: RetrievalFilters | undefined,
): { sql: string; params: unknown[] } => {
  if (!filters) return { sql: "", params: [] };
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.tags && filters.tags.length > 0) {
    clauses.push("JSON_OVERLAPS(d.tags, CAST(? AS JSON))");
    params.push(JSON.stringify(filters.tags));
  }
  if (filters.docTypes && filters.docTypes.length > 0) {
    clauses.push("d.doc_type IN (?)");
    params.push(filters.docTypes);
  }
  if (filters.from) {
    clauses.push("d.effective_at >= ?");
    params.push(filters.from);
  }
  if (filters.to) {
    clauses.push("d.effective_at <= ?");
    params.push(filters.to);
  }
  return { sql: clauses.map((clause) => `AND ${clause}`).join(" "), params };
};
