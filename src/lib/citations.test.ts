import { expect, test } from "vitest";
import {
  countInvalidCitations,
  isGeneralKnowledgeLine,
  parseCitationNumbers,
  parseSourcedCitationNumbers,
} from "@/lib/citations";

test("解析单个、连写和逗号分隔的引用", () => {
  expect(parseCitationNumbers("结论见 [1]，补充见 [2][3] 和 [4, 5]")).toEqual([1, 2, 3, 4, 5]);
  expect(parseCitationNumbers("[1，2] 和 [1、2]")).toEqual([1, 2, 1, 2]);
});

test("不把四位年份或普通方括号当成引用", () => {
  expect(parseCitationNumbers("2026 年 [2024] 的数据，[注] 不是引用")).toEqual([]);
  expect(parseCitationNumbers("只有 [0] 这种非法编号")).toEqual([]);
});

test("无效引用按出现次数统计", () => {
  const sources = [{ index: 1 }, { index: 2 }];
  expect(countInvalidCitations("见 [1] 和 [2]", sources)).toBe(0);
  expect(countInvalidCitations("见 [1]、[3] 和 [9]", sources)).toBe(2);
  // 同一个无效编号出现两次算两处
  expect(countInvalidCitations("[7] 与 [7]", sources)).toBe(2);
});

test("通用知识行：标记开头、列表项、加粗标题都算", () => {
  expect(isGeneralKnowledgeLine("【通用知识】KV cache 能省显存")).toBe(true);
  expect(isGeneralKnowledgeLine("- 【通用知识】KV cache 能省显存")).toBe(true);
  expect(isGeneralKnowledgeLine("1. **【通用知识】**先量化再切分")).toBe(true);
  expect(isGeneralKnowledgeLine("补充说明：【通用知识】放在句首才算")).toBe(false);
  expect(isGeneralKnowledgeLine("资料里写了检索流程 [1]")).toBe(false);
});

test("通用知识段落里的编号不算引用，也不会被当成无效引用报警", () => {
  const text = ["检索分两路 [1][2]。", "", "【通用知识】一般还会加一层精排 [3]。"].join("\n");
  expect(parseSourcedCitationNumbers(text)).toEqual([1, 2]);
  // [3] 不在来源里，但它是通用知识段落里的编号，不该报“引用无法对应资料”
  expect(countInvalidCitations(text, [{ index: 1 }, { index: 2 }])).toBe(0);
});

test("整条回答都是通用知识时，编号全部忽略", () => {
  const text = "知识库中没有找到相关内容，以下根据通用知识回答。\n状态机一般有这几种状态 [2][3]。";
  expect(parseSourcedCitationNumbers(text)).toEqual([]);
  expect(countInvalidCitations(text, [])).toBe(0);
});

