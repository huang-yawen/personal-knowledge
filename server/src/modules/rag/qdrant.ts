import { config } from "../../config";
import { currentUserId } from "../auth/context";
import { qdrantFilterConditions, type RetrievalFilters } from "./filters";

const { url, collection } = config.qdrant;
const UPSERT_BATCH = 100;

// 分块的元数据副本：检索时在 Qdrant 里按它过滤，改标签或日期时要同步更新（setDocumentPayload）
export type ChunkPayloadMeta = {
  // 标签数组，用 keyword 索引支持「任一命中」
  tags: string[];
  doc_type: string | null;
  // 生效日期转成 20260101 这样的整数：Qdrant 的 range 过滤只支持数值
  effective_at: number | null;
};

export type ChunkPoint = {
  id: string;
  vector: number[];
  payload: {
    user_id: number;
    knowledge_base_id: number;
    document_id: number;
    chunk_id: number;
    page_number: number | null;
  } & ChunkPayloadMeta;
};

const request = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return response;
};

const failed = async (action: string, response: Response) =>
  new Error(`Qdrant ${action}失败（HTTP ${response.status}）：${(await response.text()).slice(0, 200)}`);

type CollectionInfo = {
  result: { config: { params: { vectors: { size?: number; [name: string]: unknown } } } };
};

// 检索时会被过滤的 payload 字段：前三个是用户 / 知识库 / 文档范围，后三个是元数据。
// 没有索引时 Qdrant 也能过滤，但会退化成全量扫描
const INDEXES: { field: string; schema: "integer" | "keyword" }[] = [
  { field: "user_id", schema: "integer" },
  { field: "knowledge_base_id", schema: "integer" },
  { field: "document_id", schema: "integer" },
  { field: "tags", schema: "keyword" },
  { field: "doc_type", schema: "keyword" },
  { field: "effective_at", schema: "integer" },
];

// PUT index 是幂等的（已存在时直接返回成功），所以老集合也能用同一段代码补齐后加的字段
const ensureIndexes = async () => {
  for (const { field, schema } of INDEXES) {
    const indexed = await request("PUT", `/collections/${collection}/index?wait=true`, {
      field_name: field,
      field_schema: schema,
    });
    if (!indexed.ok) throw await failed("创建索引", indexed);
  }
};

const init = async () => {
  const response = await request("GET", `/collections/${collection}`);
  if (response.status === 404) {
    const created = await request("PUT", `/collections/${collection}`, {
      vectors: { size: config.embedding.dimensions, distance: "Cosine" },
    });
    if (!created.ok) throw await failed("创建集合", created);
    await ensureIndexes();
    return;
  }
  if (!response.ok) throw await failed("读取集合", response);

  // 已有集合时确认向量维度一致，避免换了 Embedding 模型后写入失败或结果错乱
  const { vectors } = ((await response.json()) as CollectionInfo).result.config.params;
  const size = typeof vectors.size === "number" ? vectors.size : (vectors[""] as { size?: number } | undefined)?.size;
  if (size !== config.embedding.dimensions) {
    throw new Error(`Qdrant 集合维度为 ${size}，与配置的 ${config.embedding.dimensions} 不一致，请重建集合`);
  }
  // 迁移到带元数据过滤的版本后，已有集合要补 tags / doc_type / effective_at 的索引
  await ensureIndexes();
};

let ready: Promise<void> | undefined;

// 集合只初始化一次；失败时清掉缓存，下次调用重试
export const ensureCollection = () => {
  ready ??= init().catch((error: unknown) => {
    ready = undefined;
    throw error;
  });
  return ready;
};

export const upsertPoints = async (points: ChunkPoint[]) => {
  await ensureCollection();
  for (let i = 0; i < points.length; i += UPSERT_BATCH) {
    const response = await request("PUT", `/collections/${collection}/points?wait=true`, {
      points: points.slice(i, i + UPSERT_BATCH),
    });
    if (!response.ok) throw await failed("写入向量", response);
  }
};

// 按文档、知识库或用户删除向量
export const deleteVectors = async (field: "document_id" | "knowledge_base_id" | "user_id", id: number) => {
  await ensureCollection();
  const response = await request("POST", `/collections/${collection}/points/delete?wait=true`, {
    filter: { must: [{ key: field, match: { value: id } }] },
  });
  if (!response.ok) throw await failed("删除向量", response);
};

// 改了标签 / 类型 / 生效日期后，把新的元数据同步到这份文档的所有向量上。
// document_id 全局唯一，不用再加 user_id 条件
export const setDocumentPayload = async (documentId: number, payload: ChunkPayloadMeta) => {
  await ensureCollection();
  const response = await request("POST", `/collections/${collection}/points/payload?wait=true`, {
    payload,
    filter: { must: [{ key: "document_id", match: { value: documentId } }] },
  });
  if (!response.ok) throw await failed("更新元数据", response);
};

export type SearchHit = { score: number; payload: ChunkPoint["payload"] };

// 检索总是先按用户过滤，再按知识库过滤（不传或为空则搜索全部知识库），最后叠加元数据范围
export const searchPoints = async (
  vector: number[],
  options: { knowledgeBaseIds?: number[]; limit: number; filters?: RetrievalFilters },
) => {
  await ensureCollection();
  const must: object[] = [{ key: "user_id", match: { value: currentUserId() } }];
  if (options.knowledgeBaseIds && options.knowledgeBaseIds.length > 0) {
    must.push({ key: "knowledge_base_id", match: { any: options.knowledgeBaseIds } });
  }
  must.push(...qdrantFilterConditions(options.filters));
  const response = await request("POST", `/collections/${collection}/points/query`, {
    query: vector,
    limit: options.limit,
    with_payload: true,
    filter: { must },
  });
  if (!response.ok) throw await failed("检索", response);
  return ((await response.json()) as { result: { points: SearchHit[] } }).result.points;
};
