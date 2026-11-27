import assert from "node:assert/strict";
import { test } from "node:test";
import { collectAnswerCitations, isGeneralKnowledgeLine } from "./citations";

const sorted = (set: Set<number>) => [...set].sort((a, b) => a - b);

test("识别通用知识行：标记开头、列表项、加粗标题都算", () => {
  assert.equal(isGeneralKnowledgeLine("【通用知识】KV cache 能省显存"), true);
  assert.equal(isGeneralKnowledgeLine("- 【通用知识】KV cache 能省显存"), true);
  assert.equal(isGeneralKnowledgeLine("1. **【通用知识】**先量化再切分"), true);
  assert.equal(isGeneralKnowledgeLine("### 【通用知识】补充说明"), true);
  assert.equal(isGeneralKnowledgeLine("资料里写了检索流程 [1]"), false);
  assert.equal(isGeneralKnowledgeLine("补充说明：【通用知识】放在句首才算"), false);
});

test("通用知识段落里的编号不生成来源，资料段照常生成", () => {
  const answer = [
    "检索分两路：向量召回 [1] 和关键词召回 [2]。",
    "",
    "【通用知识】一般还会加一层精排，代价是几百毫秒 [3]。",
  ].join("\n");
  const { cited, generalKnowledgeCitations } = collectAnswerCitations(answer);
  assert.deepEqual(sorted(cited), [1, 2]);
  assert.equal(generalKnowledgeCitations, 1);
});

test("通用知识列表项的续行仍算同一段", () => {
  const answer = ["- 【通用知识】第一条说明", "  续行里带了编号 [4]", "资料段 [1]"].join("\n");
  const { cited, generalKnowledgeCitations } = collectAnswerCitations(answer);
  assert.deepEqual(sorted(cited), [1]);
  assert.equal(generalKnowledgeCitations, 1);
});

test("空行之后的列表项重新按资料段判断，不会一路判成通用知识", () => {
  const answer = ["- 【通用知识】第一条 [5]", "- 第二条来自资料 [2]"].join("\n");
  const { cited, generalKnowledgeCitations } = collectAnswerCitations(answer);
  // 第二条是新列表项，不能因为上一条是通用知识就吞掉它的来源
  assert.deepEqual(sorted(cited), [2]);
  assert.equal(generalKnowledgeCitations, 1);
});

test("整条回答都是通用知识时，所有编号都不算来源", () => {
  const answer = "知识库中没有找到相关内容，以下根据通用知识回答。\n状态机一般有这几种状态 [2][3]。";
  const { cited, generalKnowledgeCitations } = collectAnswerCitations(answer);
  assert.deepEqual(sorted(cited), []);
  assert.equal(generalKnowledgeCitations, 2);
});

test("申明里带编号说明模型自相矛盾时，不按整条通用知识处理", () => {
  const answer = "知识库中没有找到相关内容 [1]，但资料 [1] 提到了导出。";
  const { cited } = collectAnswerCitations(answer);
  assert.deepEqual(sorted(cited), [1]);
});

test("没有通用知识时行为不变，年份和非法编号也不算引用", () => {
  const answer = "2026 年 [2024] 的计划见 [1]，[注] 不是引用。";
  const { cited, generalKnowledgeCitations } = collectAnswerCitations(answer);
  assert.deepEqual(sorted(cited), [1]);
  assert.equal(generalKnowledgeCitations, 0);
});
