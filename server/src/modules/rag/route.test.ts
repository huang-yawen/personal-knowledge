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
const { buildLiteralQuery, decideRoute, isLiteralQuery } = await import("./route");

test("型号、错误码、版本号、路径、驼峰标识符判定为字面型", () => {
  for (const query of [
    "ERR-4012 是什么错误",
    "bge-m3 的向量维度是多少",
    "GET /api/chat 返回什么",
    "useEffect 什么时候执行",
    "1.2.3 版本改了什么",
    "RERANK_ENABLED 打开后有什么变化",
  ]) {
    assert.equal(isLiteralQuery(query), true, query);
  }
});

test("普通自然语句不判定为字面型（否则每条问题都白打一次 MySQL）", () => {
  for (const query of [
    "",
    "   ",
    "如何备份我的笔记",
    "怎么部署这个项目",
    "这个项目用了什么技术栈",
    "为什么这么说",
    "How do I deploy this project",
  ]) {
    assert.equal(isLiteralQuery(query), false, query);
  }
});

test("引号/书名号里的短语判定为字面型", () => {
  assert.equal(isLiteralQuery("帮我查一下“结构感知切片”是什么"), true);
  assert.equal(isLiteralQuery("《部署手册》在哪"), true);
});

test("引号短语提取成必须命中的短语，其余部分保持宽松", () => {
  assert.equal(buildLiteralQuery('"结构感知切片" 是什么'), '+"结构感知切片" 是什么');
});

test("标识符加引号：裸写 bge-m3 会被布尔模式解析成「排除 m3」", () => {
  const built = buildLiteralQuery("bge-m3 支持多长文本");
  assert.equal(built, '+"bge-m3" 支持多长文本');
});

test("错误码按完整片段命中，不被前缀规则切碎", () => {
  assert.equal(buildLiteralQuery("ERR-4012 怎么解决"), '+"ERR-4012" 怎么解决');
});

test("全是布尔运算符时构造出空查询，避免空检索", () => {
  assert.equal(buildLiteralQuery("+++ --"), "");
});

test("auto：字面型查询即使全局关闭混合检索也两路都跑", () => {
  assert.deepEqual(decideRoute("ERR-4012 是什么", "auto", false), {
    route: "both",
    routeReason: "literal-query",
    literalQuery: '+"ERR-4012" 是什么',
  });
});

test("auto：普通问题跟随全局配置", () => {
  assert.equal(decideRoute("怎么备份笔记", "auto", false).route, "dense");
  assert.equal(decideRoute("怎么备份笔记", "auto", true).route, "both");
  assert.equal(decideRoute("怎么备份笔记", "auto", true).routeReason, "global-config");
});

test("显式指定 dense / hybrid 时按指定执行", () => {
  assert.equal(decideRoute("怎么备份笔记", "dense", true).route, "dense");
  assert.equal(decideRoute("怎么备份笔记", "hybrid", false).route, "both");
});
