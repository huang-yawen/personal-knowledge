/**
 * 文档元数据：标签、资料类型、生效日期。
 *
 * 这三个字段同时被两处用到——文档列表里编辑，检索时用来限定范围——所以校验规则
 * 放在一个模块里，避免前端能存进去、检索却过滤不到的情况。
 */

// 资料类型是一层比标签更粗的分类，给检索面板做一个下拉框就够了，不做自由输入
export const DOC_TYPES = ["报告", "论文", "合同", "规范", "手册", "其他"] as const;
export const MAX_TAGS = 8;
export const MAX_TAG_LENGTH = 24;

export type DocumentMetadata = {
  tags: string[];
  docType: string | null;
  // YYYY-MM-DD；不用 Date 是为了避开时区把「2026-01-01」变成「2025-12-31」
  effectiveAt: string | null;
};

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

// 标签去掉首尾空白，内部连续空白压成一个，避免「财报 」「 财报」被当成两个标签
export const normalizeTag = (value: string) => value.trim().replace(/\s+/g, " ");

/** 标签数组：最多 MAX_TAGS 个，每个 1~MAX_TAG_LENGTH 个字符，去重后返回；非法返回 "invalid" */
export const parseTags = (value: unknown): string[] | "invalid" => {
  if (!Array.isArray(value) || value.length > MAX_TAGS) return "invalid";
  const tags: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return "invalid";
    const tag = normalizeTag(item);
    if (!tag || Array.from(tag).length > MAX_TAG_LENGTH) return "invalid";
    // 前端用逗号分隔录入，标签里再带逗号会拆不回来
    if (tag.includes(",")) return "invalid";
    if (!tags.includes(tag)) tags.push(tag);
  }
  return tags;
};

/** 资料类型：null / 空串表示未分类；不在固定列表里的值返回 "invalid" */
export const parseDocType = (value: unknown): string | null | "invalid" => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return "invalid";
  const type = value.trim();
  if (!type) return null;
  return (DOC_TYPES as readonly string[]).includes(type) ? type : "invalid";
};

/** 生效日期：null / 空串表示未设置；只接受真实存在的 YYYY-MM-DD */
export const parseEffectiveAt = (value: unknown): string | null | "invalid" => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return "invalid";
  const text = value.trim();
  if (!text) return null;
  const match = DATE_PATTERN.exec(text);
  if (!match) return "invalid";
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  // 2026-02-30 这种会被 Date 进位成 3 月，回读一次就能发现
  const real =
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return real ? text : "invalid";
};

// 2026-01-01 → 20260101：Qdrant 的 range 过滤只支持数值，日期转整数后字典序即时间序
export const dateToInt = (date: string) => Number(date.replace(/-/g, ""));

/** 日期范围：两个端点都可以省略；from 晚于 to 视为非法 */
export const parseDateRange = (
  from: unknown,
  to: unknown,
): { from: string | null; to: string | null } | "invalid" => {
  const start = parseEffectiveAt(from);
  const end = parseEffectiveAt(to);
  if (start === "invalid" || end === "invalid") return "invalid";
  if (start && end && start > end) return "invalid";
  return { from: start, to: end };
};

export type MetadataPatch = {
  tags?: string[];
  docType?: string | null;
  effectiveAt?: string | null;
};

/**
 * 从 PATCH 请求体里取出要改的字段：没带的字段保持不变，显式传 null / 空串表示清空。
 * 返回字符串表示校验失败，文案可以直接展示给用户。
 */
export const parseMetadataPatch = (body: Record<string, unknown>): MetadataPatch | string => {
  const patch: MetadataPatch = {};
  if (body.tags !== undefined) {
    const tags = parseTags(body.tags);
    if (tags === "invalid") return `标签最多 ${MAX_TAGS} 个，每个不超过 ${MAX_TAG_LENGTH} 个字符，且不能包含逗号`;
    patch.tags = tags;
  }
  if (body.docType !== undefined) {
    const docType = parseDocType(body.docType);
    if (docType === "invalid") return `资料类型只能是：${DOC_TYPES.join("、")}`;
    patch.docType = docType;
  }
  if (body.effectiveAt !== undefined) {
    const effectiveAt = parseEffectiveAt(body.effectiveAt);
    if (effectiveAt === "invalid") return "生效日期格式不正确，应为 YYYY-MM-DD";
    patch.effectiveAt = effectiveAt;
  }
  return patch;
};

/**
 * 写进 Qdrant payload 的元数据副本。
 *
 * 检索的召回阶段在 Qdrant 里按这些字段过滤，所以每次改标签或日期都要同步过去；
 * 字段名用下划线，与 payload 里已有的 user_id / knowledge_base_id 保持一致。
 */
export const payloadMetadata = (input: {
  tags: string[] | null;
  docType: string | null;
  effectiveAt: string | null;
}) => ({
  tags: input.tags ?? [],
  doc_type: input.docType,
  effective_at: input.effectiveAt ? dateToInt(input.effectiveAt) : null,
});

// 直接从数据库行（tags / doc_type / effective_at 三列的原始值）生成 payload 元数据：
// 写入向量时走这一条，不用先转成 camelCase 再转回来
export const payloadMetadataFromRow = (row: Record<string, unknown>) =>
  payloadMetadata({
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : null,
    docType: typeof row.doc_type === "string" && row.doc_type ? row.doc_type : null,
    effectiveAt: typeof row.effective_at === "string" && row.effective_at ? row.effective_at : null,
  });

// 前端展示用：把数据库里的三个字段整成一致的形状
export const toMetadata = (row: {
  tags?: unknown;
  docType?: unknown;
  effectiveAt?: unknown;
}): DocumentMetadata => ({
  tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
  docType: typeof row.docType === "string" && row.docType ? row.docType : null,
  effectiveAt: typeof row.effectiveAt === "string" && row.effectiveAt ? row.effectiveAt : null,
});
