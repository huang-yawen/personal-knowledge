import assert from "node:assert/strict";
import { test } from "node:test";
import { assessQuality, needsReview } from "./quality";

const page = (text: string, number: number | null = null) => ({ page: number, text });

const normalMarkdown = [
  "# 2026 Q2 经营简报",
  "",
  "本季度公司整体收入 3.2 亿元，同比增长 18.4%，客户数达到 757 家。",
  "",
  "## 分区域收入",
  "",
  "| 区域 | 收入 |",
  "| --- | --- |",
  "| 华东 | 12800 |",
  "| 华南 | 7400 |",
].join("\n");

test("正常文档：质量 ok，表格行数不含分隔行", () => {
  const quality = assessQuality([page(normalMarkdown)], { ocrUsed: false });
  assert.equal(quality.level, "ok");
  assert.equal(quality.score, 100);
  assert.equal(quality.headings, 2);
  // 表头 + 两行数据；分隔行 | --- | --- | 不算
  assert.equal(quality.tableRows, 3);
  assert.equal(quality.pageCount, null);
  assert.deepEqual(quality.issues, []);
  assert.equal(needsReview(quality), false);
});

test("PDF 每页字数太少：判为 bad，并提示可能是扫描件或双栏", () => {
  const quality = assessQuality([page("只有一点点字。", 1), page("第二页也只有几行。", 2)], { ocrUsed: false });
  assert.equal(quality.level, "bad");
  assert.equal(quality.pageCount, 2);
  assert.ok(quality.charsPerPage !== null && quality.charsPerPage < 100);
  assert.ok(quality.issues.some((issue) => issue.includes("扫描件")));
  assert.ok(quality.score < 60);
  assert.equal(needsReview(quality), true);
});

test("OCR 出来的文字：warn，提醒抽查引用", () => {
  const quality = assessQuality([page(normalMarkdown)], { ocrUsed: true });
  assert.equal(quality.level, "warn");
  assert.equal(quality.score, 80);
  assert.equal(quality.ocrUsed, true);
  assert.deepEqual(quality.issues, ["按扫描件 OCR 识别，建议抽查引用内容是否准确"]);
});

test("乱码占比过高：判为 bad，并给出比例", () => {
  const quality = assessQuality([page("正常文字\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD".repeat(40))], { ocrUsed: false });
  assert.equal(quality.level, "bad");
  assert.ok(quality.issues.some((issue) => issue.includes("% 的字符无法识别")));
});

test("几乎没字：判为 bad，说明可能是空文件或加密文档", () => {
  const quality = assessQuality([page("abc", 1)], { ocrUsed: false });
  assert.equal(quality.level, "bad");
  assert.ok(quality.issues.some((issue) => issue.includes("几乎没解析出文字")));
});

test("每页 100~200 字的 PDF：warn 但不阻断", () => {
  const text = "本页是一张图表说明，文字不多。".repeat(8);
  const quality = assessQuality([page(text, 1)], { ocrUsed: false });
  assert.equal(quality.level, "warn");
  assert.ok(quality.issues.some((issue) => issue.includes("可能只解析到部分内容")));
});
