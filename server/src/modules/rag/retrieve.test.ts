import assert from "node:assert/strict";
import { test } from "node:test";

// config 在导入时校验必填环境变量，这里给测试用的假值；连接池是惰性的，不会真的连数据库
Object.assign(process.env, {
  EMBEDDING_API_KEY: "x",
  EMBEDDING_BASE_URL: "http://localhost",
  EMBEDDING_MODEL: "x",
  EMBEDDING_DIMENSIONS: "1024",
  DEEPSEEK_API_KEY: "x",
  DEEPSEEK_BASE_URL: "http://localhost",
  DEEPSEEK_MODEL: "x",
  QDRANT_URL: "http://localhost:6333",
  MYSQL_USER: "x",
  MYSQL_DATABASE: "x",
});
const { filterByScore, selectDiverse } = await import("./retrieve");

const hits = [{ score: 0.82 }, { score: 0.61 }, { score: 0.4 }, { score: 0.12 }];

test("下限为 0 表示不过滤", () => {
  assert.deepEqual(filterByScore(hits, 0), hits);
  assert.deepEqual(filterByScore(hits, -1), hits);
});

test("低于下限的命中被丢弃，等于下限的保留，顺序不变", () => {
  assert.deepEqual(filterByScore(hits, 0.4), [{ score: 0.82 }, { score: 0.61 }, { score: 0.4 }]);
  assert.deepEqual(filterByScore(hits, 0.5), [{ score: 0.82 }, { score: 0.61 }]);
});

test("全部低于下限时返回空数组", () => {
  assert.deepEqual(filterByScore(hits, 0.9), []);
});

test("空输入返回空数组", () => {
  assert.deepEqual(filterByScore([], 0.5), []);
});

const chunkOf = (chunkId: number, content: string, score: number) => ({
  chunkId,
  knowledgeBaseId: 1,
  documentId: 1,
  documentName: "文档.md",
  page: null,
  content,
  score,
  matchedBy: "dense" as const,
});

const ABOUT_CHUNK = "检索命中子块之后会喂给模型父段内容以便补全上下文信息";
const ABOUT_CHUNK_RESTATED = "检索命中子块之后会喂给模型父段内容以便补全上下文背景";
const ABOUT_DEPLOY = "部署时需要先启动向量库然后执行数据库迁移脚本再重启服务";

test("几乎重复的块只保留得分高的那条", () => {
  const picked = selectDiverse(
    [
      chunkOf(1, ABOUT_CHUNK, 0.9),
      chunkOf(2, ABOUT_CHUNK.replace("信息", "资料"), 0.85), // 只差一个词，属于同一段的重叠块
      chunkOf(3, ABOUT_DEPLOY, 0.5),
    ],
    5,
  );
  assert.deepEqual(
    picked.map((c) => c.chunkId),
    [1, 3],
  );
});

test("MMR 让不同主题的块挤进 topK，而不是被同一段的重叠块占满", () => {
  const picked = selectDiverse(
    [chunkOf(1, ABOUT_CHUNK, 0.9), chunkOf(2, ABOUT_CHUNK_RESTATED, 0.85), chunkOf(3, ABOUT_DEPLOY, 0.8)],
    2,
  );
  // 2 与 1 高度重叠，虽然分数更高，但被 3 挤掉
  assert.deepEqual(
    picked.map((c) => c.chunkId),
    [1, 3],
  );
});

test("选了精排分就按精排分算相关性", () => {
  const picked = selectDiverse(
    [
      { ...chunkOf(1, ABOUT_CHUNK, 0.1), rerankScore: 0.2 },
      { ...chunkOf(2, ABOUT_DEPLOY, 0.9), rerankScore: 0.95 },
    ],
    1,
  );
  assert.deepEqual(
    picked.map((c) => c.chunkId),
    [2],
  );
});

test("limit 大于候选数时全给，小于时截断", () => {
  const cands = [chunkOf(1, ABOUT_CHUNK, 0.9), chunkOf(2, ABOUT_DEPLOY, 0.8)];
  assert.equal(selectDiverse(cands, 10).length, 2);
  assert.equal(selectDiverse(cands, 1).length, 1);
});
