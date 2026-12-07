import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DOC_TYPES,
  dateToInt,
  parseDocType,
  parseEffectiveAt,
  parseMetadataPatch,
  parseTags,
  payloadMetadataFromRow,
  toMetadata,
} from "./metadata";

test("标签去掉首尾空白、去重，顺序按录入顺序", () => {
  assert.deepEqual(parseTags([" 财报 ", "财报", "2026 Q2", "a  b"]), ["财报", "2026 Q2", "a b"]);
});

test("标签数量、长度、类型不合法时整体拒绝", () => {
  assert.equal(parseTags(Array.from({ length: 9 }, (_, i) => `tag${i}`)), "invalid");
  assert.equal(parseTags(["x".repeat(25)]), "invalid");
  assert.equal(parseTags(["ok", 42]), "invalid");
  assert.equal(parseTags("财报"), "invalid");
  // 空串 / 纯空白没有意义，直接拒绝，避免存进去一个看不见的标签
  assert.equal(parseTags([""]), "invalid");
  // 前端用逗号分隔录入，存进来的标签再带逗号就拆不回来了
  assert.equal(parseTags(["财报,2026"]), "invalid");
});

test("标签为空数组是合法的（表示清空）", () => {
  assert.deepEqual(parseTags([]), []);
});

test("资料类型只接受固定列表，空值表示未分类", () => {
  assert.equal(parseDocType(DOC_TYPES[0]), DOC_TYPES[0]);
  assert.equal(parseDocType("不存在的类型"), "invalid");
  assert.equal(parseDocType(null), null);
  assert.equal(parseDocType("  "), null);
});

test("生效日期必须是真实存在的 YYYY-MM-DD", () => {
  assert.equal(parseEffectiveAt("2026-03-31"), "2026-03-31");
  assert.equal(parseEffectiveAt(" 2026-01-01 "), "2026-01-01");
  assert.equal(parseEffectiveAt(""), null);
  assert.equal(parseEffectiveAt(null), null);
  // 2 月没有 30 号：Date 会进位成 3 月，必须回读日期确认
  assert.equal(parseEffectiveAt("2026-02-30"), "invalid");
  assert.equal(parseEffectiveAt("2026-13-01"), "invalid");
  assert.equal(parseEffectiveAt("2026/01/01"), "invalid");
  assert.equal(parseEffectiveAt(20260101), "invalid");
});

test("PATCH 请求体：没带的字段保持不变，显式 null 表示清空", () => {
  assert.deepEqual(parseMetadataPatch({}), {});
  assert.deepEqual(parseMetadataPatch({ tags: ["财报"], docType: "报告", effectiveAt: "2026-03-31" }), {
    tags: ["财报"],
    docType: "报告",
    effectiveAt: "2026-03-31",
  });
  assert.deepEqual(parseMetadataPatch({ tags: [], docType: null, effectiveAt: null }), {
    tags: [],
    docType: null,
    effectiveAt: null,
  });
  assert.equal(parseMetadataPatch({ docType: "不存在的类型" }), `资料类型只能是：${DOC_TYPES.join("、")}`);
  assert.equal(parseMetadataPatch({ effectiveAt: "2026-02-30" }), "生效日期格式不正确，应为 YYYY-MM-DD");
});

test("日期转整数后字典序即时间序", () => {
  assert.equal(dateToInt("2026-01-01"), 20260101);
  assert.equal(dateToInt("2026-12-31"), 20261231);
});

test("写进 Qdrant 的元数据：没有标签给空数组，没有日期给 null", () => {
  assert.deepEqual(payloadMetadataFromRow({ tags: ["财报"], doc_type: "报告", effective_at: "2026-03-31" }), {
    tags: ["财报"],
    doc_type: "报告",
    effective_at: 20260331,
  });
  // 老文档这三列都是 NULL，payload 里给空数组而不是 undefined，过滤「任一标签」时不会误命中
  assert.deepEqual(payloadMetadataFromRow({ tags: null, doc_type: null, effective_at: null }), {
    tags: [],
    doc_type: null,
    effective_at: null,
  });
});

test("接口返回的元数据形状统一：空标签给空数组", () => {
  assert.deepEqual(toMetadata({ tags: null, docType: null, effectiveAt: null }), {
    tags: [],
    docType: null,
    effectiveAt: null,
  });
  assert.deepEqual(toMetadata({ tags: ["a"], docType: "报告", effectiveAt: "2026-01-01" }), {
    tags: ["a"],
    docType: "报告",
    effectiveAt: "2026-01-01",
  });
});
