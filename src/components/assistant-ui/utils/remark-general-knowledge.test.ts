import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { expect, test } from "vitest";
import { remarkCitations } from "./remark-citations";
import { remarkGeneralKnowledge } from "./remark-general-knowledge";

type Node = {
  type: string;
  value?: string;
  url?: string;
  children?: Node[];
  data?: { hProperties?: Record<string, unknown> };
};

const run = (tree: Node): Node => {
  remarkGeneralKnowledge()(tree);
  return tree;
};

const paragraph = (value: string): Node => ({ type: "paragraph", children: [{ type: "text", value }] });

test("通用知识段落被标成独立块，标记和段内编号都会被去掉", () => {
  const tree = run({
    type: "root",
    children: [paragraph("【通用知识】KV cache 能省显存 [3]，代价是精度损失。")],
  });

  const block = tree.children?.[0];
  expect(block?.data?.hProperties).toMatchObject({ className: "aui-md-general", "data-marked": "1" });
  // 标记交给 CSS 徽标展示，正文里不再重复；编号清掉，避免被当成资料出处
  expect(block?.children?.map((node) => node.value).join("")).toBe("KV cache 能省显存，代价是精度损失。");
});

test("列表项里的通用知识按段落处理，普通资料段落不受影响", () => {
  const tree = run({
    type: "root",
    children: [
      paragraph("检索分两路：向量召回 [1] 和关键词召回 [2]。"),
      { type: "list", children: [{ type: "listItem", children: [paragraph("【通用知识】一般还会加一层精排 [3]。")] }] },
    ],
  });

  expect(tree.children?.[0].data).toBeUndefined();
  expect(tree.children?.[0].children?.[0].value).toBe("检索分两路：向量召回 [1] 和关键词召回 [2]。");
  const item = tree.children?.[1].children?.[0].children?.[0];
  expect(item?.data?.hProperties).toMatchObject({ className: "aui-md-general" });
  expect(item?.children?.[0].value).toBe("一般还会加一层精排。");
});

test("代码块和行内代码里的编号保持原样", () => {
  const tree = run({
    type: "root",
    children: [
      {
        type: "paragraph",
        children: [
          { type: "text", value: "【通用知识】示例：" },
          { type: "inlineCode", value: "data[1]" },
          { type: "text", value: " 结束 [2]" },
        ],
      },
    ],
  });

  const block = tree.children?.[0];
  expect(block?.children?.some((node) => node.type === "inlineCode" && node.value === "data[1]")).toBe(true);
  expect(block?.children?.map((node) => node.value ?? "").join("")).not.toContain("[2]");
});

test("标记被模型拆进加粗时仍然识别，且不吞掉标记文字", () => {
  const tree = run({
    type: "root",
    children: [
      {
        type: "paragraph",
        children: [{ type: "strong", children: [{ type: "text", value: "【通用知识】" }] }, { type: "text", value: "开头的说明 [4]" }],
      },
    ],
  });

  const block = tree.children?.[0];
  expect(block?.data?.hProperties).toMatchObject({ className: "aui-md-general", "data-marked": "1" });
  expect(block?.children?.[1].value).toBe("开头的说明");
});

test("标记出现在句中时不算通用知识块", () => {
  const tree = run({ type: "root", children: [paragraph("补充说明：【通用知识】一般还会加精排 [1]。")] });
  expect(tree.children?.[0].data).toBeUndefined();
  expect(tree.children?.[0].children?.[0].value).toContain("[1]");
});

test("接上 react-markdown 后，通用知识块真的带上样式类，引用链接不受影响", () => {
  const html = renderToStaticMarkup(
    createElement(Markdown, {
      remarkPlugins: [remarkGfm, remarkGeneralKnowledge, remarkCitations],
      children: "检索分两路 [1]。\n\n【通用知识】一般还会加一层精排 [3]。",
    }),
  );

  expect(html).toContain("aui-md-general");
  expect(html).toContain('data-marked="1"');
  // 正文里不再出现标记和通用知识的编号，资料引用照常变成 #cite- 链接
  expect(html).not.toContain("【通用知识】");
  expect(html).not.toContain("[3]");
  expect(html).toContain("#cite-1");
});
