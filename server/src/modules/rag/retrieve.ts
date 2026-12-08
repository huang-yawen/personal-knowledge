import type { RowDataPacket } from "mysql2";
import { config } from "../../config";
import { pool } from "../../db";
import { embedTexts } from "./embedding";
import { searchPoints } from "./qdrant";
import { rerankChunks } from "./rerank";
import type { KeywordHit } from "./keyword";
import { searchLiteralChunks, decideRoute, type RouteDecision } from "./route";
import { reciprocalRankFusion } from "./fuse";
import { buildContext, type ChunkKind } from "../worker/chunk";
import { currentUserId } from "../auth/context";
import { sqlFilterConditions, type RetrievalFilters } from "./filters";

export type RetrievedChunk = {
  chunkId: number;
  knowledgeBaseId: number;
  documentId: number;
  documentName: string;
  page: number | null;
  // 命中的子块正文，用于评估与引用定位
  content: string;
  // 父段上下文，进入提示词的是这个；旧分块没有父段时等于 content
  contextContent?: string;
  headingPath?: string | null;
  kind?: ChunkKind;
  // 向量相似度；只被关键词命中的分块没有余弦相似度，这里是 0
  score: number;
  // 精排后的相关性分；未开启精排或精排降级时没有
  rerankScore?: number;
  // 这一条是从哪一路检索到的
  matchedBy: "dense" | "keyword" | "both";
};

// 检索失败时给用户看的提示：区分嵌入服务不可用和其他（向量库、数据库）不可用
export const describeRetrievalError = (error: unknown) =>
  error instanceof Error && error.message.startsWith("Embedding")
    ? "嵌入服务请求失败，请检查网络后重试"
    : "检索资料失败，请确认向量库（Qdrant）和数据库已启动后重试";

// 丢弃相似度低于下限的命中。宁可少给几条资料，也不要让模型拿不相关的内容硬凑答案；
// minScore 为 0 或负数表示不启用过滤
export const filterByScore = <T extends { score: number }>(hits: T[], minScore: number): T[] =>
  minScore > 0 ? hits.filter((hit) => hit.score >= minScore) : hits;

// 检索过程的统计，由调用方传入并填充，用于日志和标定阈值
export type RetrievalStats = {
  // 向量检索命中的条数（过滤前）
  candidates: number;
  // 因为低于相似度下限被丢弃的条数
  filtered: number;
  // 关键词路命中的条数
  keywordHits: number;
  // 本次检索实际走哪一路：dense / keyword / both
  route: "dense" | "keyword" | "both";
  // 命中字面型规则的原因，用于诊断日志
  routeReason: string;
  rerankApplied: boolean;
  rerankDegraded: boolean;
  rerankMs: number | null;
  // 精排后各分块的分数（顺序与返回结果一致），用于标定 RERANK_MIN_SCORE
  rerankScores: number[] | null;
};

// 统计对象的初始值，避免每个调用方都手写一遍
export const emptyRetrievalStats = (): RetrievalStats => ({
  candidates: 0,
  filtered: 0,
  keywordHits: 0,
  route: "dense",
  routeReason: "default",
  rerankApplied: false,
  rerankDegraded: false,
  rerankMs: null,
  rerankScores: null,
});

/**
 * 将文本切成字符三元gram集合，用于计算两段文本的重复度。
 */
const trigramSet = (text: string): Set<string> => {
  const chars = Array.from(text);
  const set = new Set<string>();
  for (let i = 0; i < chars.length - 2; i++) {
    set.add(chars.slice(i, i + 3).join(""));
  }
  return set;
};

/**
 * Jaccard 相似度：|A ∩ B| / |A ∪ B|，取值 0~1，越大越重复。
 */
const jaccardSimilarity = (a: Set<string>, b: Set<string>): number => {
  let intersection = 0;
  for (const x of a) if (b.has(x)) intersection++;
  const unionSize = a.size + b.size - intersection;
  return unionSize === 0 ? 0 : intersection / unionSize;
};

/**
 * 检索结果去重 + MMR（最大边际相关性）选择。
 *
 * 1. Jaccard 去重：相邻重叠块若三元gram Jaccard > 0.8，视为重复，保留得分高的那个。
 * 2. MMR 贪婪选择：MMR = λ * relevance − (1−λ) * max_{已选} similarity，避免相邻重叠块占满 topK。
 *
 * @param cands 已按相关性排序的候选（精排后或向量顺序）
 * @param limit 最终返回数量（topK）
 * @param lambda MMR 权重，越大越看重相关性，越小越看重多样性；默认 0.7
 */
export const selectDiverse = (
  cands: RetrievedChunk[],
  limit: number,
  lambda = 0.7,
): RetrievedChunk[] => {
  // 三元组集合只算一次：MMR 每轮都要两两比较，重复计算会把复杂度从 O(n²) 变成 O(n³)
  const items = cands.map((chunk) => ({ chunk, grams: trigramSet(chunk.content) }));

  // 1. Jaccard 去重：>0.8 视为重复，保留得分高的
  const unique: typeof items = [];
  for (const item of items) {
    const isDup = unique.some((kept) => jaccardSimilarity(item.grams, kept.grams) > 0.8);
    if (!isDup) unique.push(item);
  }

  // 2. MMR 贪婪选择
  const selected: typeof items = [];
  const remaining = [...unique];
  while (selected.length < limit && remaining.length > 0) {
    let bestIdx = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i];
      const relevance = item.chunk.rerankScore ?? item.chunk.score;
      let maxSim = 0;
      for (const sel of selected) {
        const sim = jaccardSimilarity(item.grams, sel.grams);
        if (sim > maxSim) maxSim = sim;
      }
      const mmr = lambda * relevance - (1 - lambda) * maxSim;
      if (mmr > bestScore) {
        bestScore = mmr;
        bestIdx = i;
      }
    }
    selected.push(remaining.splice(bestIdx, 1)[0]);
  }
  return selected.map((item) => item.chunk);
};

// 请求里的可选 id（如知识库范围）：不传或 null 表示未指定；非法值返回 "invalid"
export const parseOptionalId = (value: unknown): number | undefined | "invalid" => {
  if (value === undefined || value === null) return undefined;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : "invalid";
};

// 请求里的知识库范围列表：不传或 null 表示全部（空数组）；必须是不超过 50 个的正整数，非法值返回 "invalid"
export const parseIdList = (value: unknown): number[] | "invalid" => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 50) return "invalid";
  if (!value.every((item) => typeof item === "number" && Number.isInteger(item) && item > 0)) return "invalid";
  return [...new Set(value as number[])];
};

// 指定的知识库必须都属于当前用户
export const ownsKnowledgeBases = async (ids: number[]) => {
  if (ids.length === 0) return true;
  const [rows] = await pool.query<RowDataPacket[]>("SELECT id FROM knowledge_bases WHERE user_id = ? AND id IN (?)", [
    currentUserId(),
    ids,
  ]);
  return rows.length === ids.length;
};

// 召回池的大小：精排要有多余候选才有排序余地，融合也要两路都有货
const recallPoolSize = (finalLimit: number) =>
  Math.min(
    Math.max(finalLimit * config.retrieval.recallMultiplier, config.retrieval.recallFloor),
    config.retrieval.maxCandidates,
  );

/**
 * 检索：向量召回 →（可选）关键词召回 → RRF 融合 →（可选）精排 → 截断。
 *
 * 三件事都可独立开关：hybrid 决定要不要跑关键词那一路，rerank 决定要不要 cross-encoder 重排。
 * 精排返回 null 表示服务不可用，会退回当前顺序；返回空数组表示判定都不相关。
 */
export const retrieveChunks = async (
  query: string,
  options: {
    knowledgeBaseIds?: number[];
    // 元数据范围过滤（标签 / 类型 / 生效日期），同时下推到向量路和关键词路
    filters?: RetrievalFilters;
    limit?: number;
    minScore?: number;
    stats?: RetrievalStats;
    rerank?: boolean;
    hybrid?: boolean;
    // 检索路由策略："auto" 按查询特征自动判定；"dense" 只跑向量；"hybrid" 两路都跑
    route?: "auto" | "dense" | "hybrid";
    // 精排用的查询；默认与检索串相同。追问时必须带上上一轮主语，否则相关性判断会失准
    rerankQuery?: string;
    // 检索过程中的阶段回调，用于向前端推送「正在精排」这类状态
    onStage?: (stage: "reranking") => void;
  } = {},
): Promise<RetrievedChunk[]> => {
  const wantRerank = options.rerank ?? config.rerank.enabled;
  const finalLimit = options.limit ?? config.retrieval.topK;

  // 最终截断：RETRIEVAL_MMR 打开时先做去重 + MMR 多样性选择，关闭时按分数顺序截断
  const finalize = (cands: RetrievedChunk[]): RetrievedChunk[] =>
    config.retrieval.mmr.enabled
      ? selectDiverse(cands, finalLimit, config.retrieval.mmr.lambda)
      : cands.slice(0, finalLimit);

  // 路由决策：auto 时字面型查询自动走关键词路，dense/hybrid 由显式配置决定
  const routeDecision: RouteDecision = decideRoute(
    query,
    options.route ?? "auto",
    config.retrieval.hybrid.enabled,
  );
  const wantHybrid = routeDecision.route !== "dense";
  const literalQuery = routeDecision.literalQuery;

  const recallLimit = wantRerank || wantHybrid ? recallPoolSize(finalLimit) : finalLimit;

  if (options.stats) {
    options.stats.route = routeDecision.route;
    options.stats.routeReason = routeDecision.routeReason;
  }

  // 两路检索互不依赖，并行发起：
  //   向量路 = embedTexts → searchPoints（内部串行，embedding 是 searchPoints 的输入）
  //   关键词路 = searchLiteralChunks（走 MySQL 全文索引，不依赖 embedding）
  // 总耗时从「embed + searchPoints + keyword」降到「max(embed + searchPoints, keyword)」，
  // 字面型查询（route=both）能省掉关键词路的串行等待。
  // 关键词路失败只记日志、退回纯向量结果，不能让主流程挂掉。
  const hitsPromise = embedTexts([query]).then(([vector]) =>
    searchPoints(vector, {
      knowledgeBaseIds: options.knowledgeBaseIds,
      limit: recallLimit,
      filters: options.filters,
    }),
  );
  const keywordPromise = wantHybrid
    ? searchLiteralChunks(literalQuery, {
        knowledgeBaseIds: options.knowledgeBaseIds,
        limit: config.retrieval.hybrid.keywordLimit,
        filters: options.filters,
      }).catch((error: unknown) => {
        console.error("[retrieval] 关键词检索失败，只用向量结果", error);
        return [] as KeywordHit[];
      })
    : Promise.resolve([] as KeywordHit[]);

  const [hits, keyword] = await Promise.all([hitsPromise, keywordPromise]);
  // 精排时会做真正的相关性判断，召回阶段的阈值可以放宽，避免在精排前误杀
  const minScore = options.minScore ?? (wantRerank ? config.retrieval.recallMinScore : config.retrieval.minScore);
  const kept = filterByScore(hits, minScore);

  if (options.stats) {
    options.stats.candidates = hits.length;
    options.stats.filtered = hits.length - kept.length;
    options.stats.keywordHits = keyword.length;
    options.stats.rerankApplied = false;
    options.stats.rerankDegraded = false;
    options.stats.rerankMs = null;
    options.stats.rerankScores = null;
  }

  const hasDense = kept.length > 0;
  const hasKeyword = keyword.length > 0;
  if (!hasDense && !hasKeyword) return [];

  // 决定候选顺序：两路都有就融合名次，只有一路就按那一路的顺序
  const denseScore = new Map(kept.map((hit) => [hit.payload.chunk_id, hit.score]));
  const keywordIds = new Set(keyword.map((hit) => hit.chunkId));
  let orderedIds: number[];
  if (hasDense && hasKeyword) {
    orderedIds = reciprocalRankFusion(
      [kept.map((hit) => hit.payload.chunk_id), keyword.map((hit) => hit.chunkId)],
      { k: config.retrieval.hybrid.rrfK, limit: recallLimit },
    ).map((hit) => hit.id);
  } else if (hasDense) {
    orderedIds = kept.map((hit) => hit.payload.chunk_id);
  } else {
    orderedIds = keyword.map((hit) => hit.chunkId);
  }

  // 取正文时再按元数据条件兜一次底：MySQL 是元数据的事实来源，Qdrant 里的是副本。
  // 改标签时同步 payload 失败的话，向量路可能还按旧标签召回，这里能把它挡住
  const filter = sqlFilterConditions(options.filters);
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT c.id, c.knowledge_base_id, c.document_id, c.content, c.page_number,
            c.heading_path, c.chunk_kind, d.original_name, s.content AS section_content
     FROM document_chunks c
     JOIN documents d ON d.id = c.document_id
     LEFT JOIN document_sections s ON s.id = c.section_id
     WHERE c.id IN (?) AND c.user_id = ? ${filter.sql}`,
    [orderedIds, currentUserId(), ...filter.params],
  );
  const byId = new Map(rows.map((row) => [row.id as number, row]));
  const chunks: RetrievedChunk[] = orderedIds.flatMap((chunkId) => {
    const row = byId.get(chunkId);
    if (!row) return [];
    const dense = denseScore.get(chunkId);
    const content = row.content as string;
    const section = row.section_content as string | null;
    return [
      {
        chunkId,
        knowledgeBaseId: row.knowledge_base_id as number,
        documentId: row.document_id as number,
        documentName: row.original_name as string,
        page: row.page_number as number | null,
        content,
        // 命中子块、喂父段：短块保证检索精度，父段保证上下文完整
        contextContent: section ? buildContext(section, content) : content,
        headingPath: (row.heading_path as string | null) ?? null,
        kind: (row.chunk_kind as ChunkKind | null) ?? "text",
        score: dense ?? 0,
        matchedBy: dense === undefined ? "keyword" : keywordIds.has(chunkId) ? "both" : "dense",
      },
    ];
  });

  if (!wantRerank) return finalize(chunks);

  // 精排：null 表示服务不可用，退回当前顺序；空数组表示精排判定都不相关
  // 只有真的会调用精排时才通知，避免前端显示一个不会发生的阶段
  if (chunks.length > 1) options.onStage?.("reranking");
  const rerankStartedAt = Date.now();
  const reranked = await rerankChunks(options.rerankQuery ?? query, chunks, { limit: finalLimit });
  if (options.stats) {
    options.stats.rerankMs = Date.now() - rerankStartedAt;
    options.stats.rerankApplied = reranked !== null;
    options.stats.rerankDegraded = reranked === null;
    options.stats.rerankScores = reranked?.map((chunk) => Number(chunk.rerankScore.toFixed(3))) ?? null;
  }
  if (reranked === null) return finalize(chunks);
  // 影子模式：照常打分并记录，但结果仍用当前顺序
  if (config.rerank.shadow) return finalize(chunks);
  return finalize(reranked);
};
