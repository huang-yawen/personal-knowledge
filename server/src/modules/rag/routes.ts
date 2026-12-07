import { Router } from "express";
import { parseOptionalId, retrieveChunks } from "./retrieve";
import { parseRetrievalFilters } from "./filters";

export const ragRouter = Router();

// 检索接口：用于验证检索效果，问答接口内部复用同一个检索函数
ragRouter.post("/search", async (req, res) => {
  const body = (typeof req.body === "object" && req.body !== null ? req.body : {}) as Record<string, unknown>;
  const query = typeof body.query === "string" ? body.query.trim() : "";
  const knowledgeBaseId = parseOptionalId(body.knowledgeBaseId);
  // 元数据范围过滤：和问答接口同一套规则，方便在这里直接验证过滤效果
  const filters = parseRetrievalFilters(body.filters);
  const limit = body.limit === undefined ? undefined : Number(body.limit);
  // 相似度下限：不传则用配置值；传 0 可以关掉过滤，看到完整的分数分布，便于标定
  const minScore = body.minScore === undefined ? undefined : Number(body.minScore);
  // 精排开关：不传则跟随配置；传 false 可以对比「精排前后」的结果差异
  const rerank = body.rerank === undefined ? undefined : body.rerank;
  // 混合检索开关：同上，方便对比两路融合前后的差异
  const hybrid = body.hybrid === undefined ? undefined : body.hybrid;

  if (!query || query.length > 500) {
    res.status(400).json({ error: "查询内容不能为空，且不能超过 500 个字符" });
    return;
  }
  if (knowledgeBaseId === "invalid") {
    res.status(400).json({ error: "知识库范围不正确" });
    return;
  }
  if (filters === "invalid") {
    res.status(400).json({ error: "筛选条件不正确（标签最多 8 个，日期格式为 YYYY-MM-DD）" });
    return;
  }
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 20)) {
    res.status(400).json({ error: "limit 需要在 1 到 20 之间" });
    return;
  }
  if (minScore !== undefined && (!Number.isFinite(minScore) || minScore < 0 || minScore > 1)) {
    res.status(400).json({ error: "minScore 需要在 0 到 1 之间" });
    return;
  }
  if (rerank !== undefined && typeof rerank !== "boolean") {
    res.status(400).json({ error: "rerank 需要是布尔值" });
    return;
  }
  if (hybrid !== undefined && typeof hybrid !== "boolean") {
    res.status(400).json({ error: "hybrid 需要是布尔值" });
    return;
  }
  res.json(
    await retrieveChunks(query, {
      knowledgeBaseIds: knowledgeBaseId === undefined ? undefined : [knowledgeBaseId],
      filters,
      limit,
      minScore,
      rerank,
      hybrid,
    }),
  );
});
