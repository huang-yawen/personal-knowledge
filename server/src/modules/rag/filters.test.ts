import assert from "node:assert/strict";
import { test } from "node:test";

import {
  activeFilterCount,
  hasFilters,
  parseRetrievalFilters,
  qdrantFilterConditions,
  sqlFilterConditions,
} from "./filters";

test("不传 filters 表示不限制范围", () => {
  assert.equal(parseRetrievalFilters(undefined), undefined);
  assert.equal(parseRetrievalFilters(null), undefined);
});

test("空数组等同于没有这项条件，前端清空选择后不用专门删字段", () => {
  assert.deepEqual(parseRetrievalFilters({}), {});
  assert.deepEqual(parseRetrievalFilters({ tags: [], docTypes: [], from: "", to: "" }), {});
});

test("标签、类型、日期都能正确解析并归一化", () => {
  assert.deepEqual(parseRetrievalFilters({ tags: [" 财报 ", "2026"] }), { tags: ["财报", "2026"] });
  assert.deepEqual(
    parseRetrievalFilters({ tags: ["财报"], docTypes: ["报告"], from: "2026-01-01", to: "2026-03-31" }),
    { tags: ["财报"], docTypes: ["报告"], from: "2026-01-01", to: "2026-03-31" },
  );
  // 只给一端也合法
  assert.deepEqual(parseRetrievalFilters({ from: "2026-01-01" }), { from: "2026-01-01" });
});

test("结构或取值不合法时整体拒绝，不静默丢掉条件", () => {
  // 静默丢掉「只看 2026 年」会让用户拿到范围外的答案，比报错更糟
  assert.equal(parseRetrievalFilters({ tags: "财报" }), "invalid");
  assert.equal(parseRetrievalFilters({ tags: ["".padEnd(30, "x")] }), "invalid");
  assert.equal(parseRetrievalFilters({ docTypes: ["不存在的类型"] }), "invalid");
  assert.equal(parseRetrievalFilters({ docTypes: [null] }), "invalid");
  assert.equal(parseRetrievalFilters({ from: "2026-02-30" }), "invalid");
  assert.equal(parseRetrievalFilters({ from: "2026-04-01", to: "2026-03-31" }), "invalid");
  assert.equal(parseRetrievalFilters([]), "invalid");
  assert.equal(parseRetrievalFilters("财报"), "invalid");
});

test("Qdrant 过滤条件：标签和类型用 any，日期用闭区间", () => {
  assert.deepEqual(qdrantFilterConditions({ tags: ["财报"], docTypes: ["报告"], from: "2026-01-01", to: "2026-03-31" }), [
    { key: "tags", match: { any: ["财报"] } },
    { key: "doc_type", match: { any: ["报告"] } },
    { key: "effective_at", range: { gte: 20260101 } },
    { key: "effective_at", range: { lte: 20260331 } },
  ]);
  assert.deepEqual(qdrantFilterConditions(undefined), []);
  assert.deepEqual(qdrantFilterConditions({}), []);
});

test("关键词路 SQL 条件：标签用 JSON_OVERLAPS 表达「任一命中」", () => {
  const filter = sqlFilterConditions({ tags: ["财报"], docTypes: ["报告"], from: "2026-01-01" });
  assert.equal(
    filter.sql,
    "AND JSON_OVERLAPS(d.tags, CAST(? AS JSON)) AND d.doc_type IN (?) AND d.effective_at >= ?",
  );
  assert.deepEqual(filter.params, [JSON.stringify(["财报"]), ["报告"], "2026-01-01"]);
  assert.deepEqual(sqlFilterConditions(undefined), { sql: "", params: [] });
});

test("hasFilters 与筛选按钮上的计数", () => {
  assert.equal(hasFilters(undefined), false);
  assert.equal(hasFilters({}), false);
  assert.equal(hasFilters({ tags: [] }), false);
  assert.equal(hasFilters({ tags: ["财报"] }), true);
  assert.equal(hasFilters({ from: "2026-01-01" }), true);
  // 标签、类型、时间范围各算一项
  assert.equal(activeFilterCount({ tags: ["a"], docTypes: ["报告"], to: "2026-03-31" }), 3);
  assert.equal(activeFilterCount({}), 0);
  assert.equal(activeFilterCount(undefined), 0);
});
