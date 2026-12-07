import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chunkPages } from "./chunk";
import { DOCX_MIME, isTableLikePage, parseFile, parsePdf, tablePageNumbers, stripPdfPrefix } from "./parse";

const textStream = (text: string) => `BT /F1 12 Tf 10 50 Td (${text}) Tj ET`;

// 手工构造的最小 PDF（Helvetica）；每页一个内容流，用来测「只转换表格页」的分支
const buildPdf = (pageContents: string[] = [textStream("Hello PDF, this sentence has enough characters to count as text.")]) => {
  const pageIds = pageContents.map((_, index) => 3 + index * 2);
  const fontId = 3 + pageContents.length * 2;
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageContents.length} >>`,
  ];
  pageContents.forEach((content, index) => {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 100] /Contents ${pageIds[index] + 1} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`,
    );
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
};

const writeTemp = async (name: string, data: Buffer) => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "pk-parse-")), name);
  await writeFile(file, data);
  return file;
};

const FIXTURE_DOCX = path.join(import.meta.dirname, "__fixtures__", "quarterly-table.docx");

test("stripPdfPrefix：文件头在前 1024 字节内都接受，并去掉前面的多余字节", () => {
  assert.equal(stripPdfPrefix(Buffer.from("hello")), null);
  const shifted = stripPdfPrefix(Buffer.concat([Buffer.from("\r\n junk "), buildPdf()]));
  assert.ok(shifted?.subarray(0, 5).toString() === "%PDF-");
  assert.equal(stripPdfPrefix(Buffer.concat([Buffer.alloc(2000), buildPdf()])), null);
});

test("正常 PDF 能提取文字和页码", async () => {
  const { pages, ocrUsed } = await parseFile(await writeTemp("a.pdf", buildPdf()), "application/pdf");
  assert.equal(ocrUsed, false);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].page, 1);
  assert.match(pages[0].text, /Hello PDF/);
});

test("文件头前有多余字节的 PDF 也能解析", async () => {
  const data = Buffer.concat([Buffer.from("\r\n\r\n junk "), buildPdf()]);
  const { pages } = await parseFile(await writeTemp("b.pdf", data), "application/pdf");
  assert.match(pages[0].text, /Hello PDF/);
});

test("损坏的 PDF 给出明确的失败原因", async () => {
  const bad = buildPdf().subarray(0, 120);
  await assert.rejects(parseFile(await writeTemp("c.pdf", bad), "application/pdf"), /PDF 解析失败/);
  await assert.rejects(parseFile(await writeTemp("d.pdf", Buffer.from("not a pdf")), "application/pdf"), /不是有效的 PDF/);
});

test("不是 zip 的 docx 会报 Word 解析失败", async () => {
  await assert.rejects(parseFile(await writeTemp("e.docx", Buffer.from("PKxxxx")), DOCX_MIME), /Word 解析失败/);
});

test("Word 文档保留标题层级和表格结构，而不是每个单元格一行", async () => {
  const { pages, ocrUsed } = await parseFile(FIXTURE_DOCX, DOCX_MIME);
  assert.equal(ocrUsed, false);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].page, null);
  const markdown = pages[0].text;
  assert.match(markdown, /^# 2026 Q2 经营简报/);
  assert.match(markdown, /\n## 分区域收入\n/);
  assert.match(markdown, /\| 区域 \| 收入 \| 同比 \| 客户数 \|/);
  assert.match(markdown, /\| 华东 \| 12800 \| \+12\.5% \| 320 \|/);
  assert.match(markdown, /\n- 华东大客户续约/);
  assert.match(markdown, /\n1\. 7 月 15 日/);
  // 纯文本提取的特征：标题和每个单元格各占一行、没有任何表格分隔行
  assert.doesNotMatch(markdown, /\n区域\n/);
  assert.doesNotMatch(markdown, /客户数\n\n华东/);
});

test("Word 表格切片后标记为 table，并带上完整的标题路径", async () => {
  const { pages } = await parseFile(FIXTURE_DOCX, DOCX_MIME);
  const { chunks, sections } = chunkPages(pages);
  const table = chunks.find((chunk) => chunk.kind === "table");
  assert.ok(table, "表格应作为一个独立分块，而不是被当成正文");
  assert.match(table.content, /^\| 区域 \| 收入 \| 同比 \| 客户数 \|\n\| --- \| --- \| --- \| --- \|/);
  assert.match(table.content, /\| 合计<br>32000 \|  \| \+18\.4% \| 757 \|/);
  assert.equal(table.headingPath, "2026 Q2 经营简报 > 分区域收入");
  assert.ok(sections.some((section) => section.headingPath === "2026 Q2 经营简报 > 主要风险"));
  // 表格只有一块：正文段落不该把表格行拆散后重复入库
  assert.equal(chunks.filter((chunk) => chunk.kind === "table").length, 1);
});

test("isTableLikePage：数字密集且几乎没有句子的页才算表格页", () => {
  const table =
    "Revenue 12800 12.5 % 320 7400 21.0 % 186 6900 8.2 % 154 4900 33.6 % 97 Total 32000 18.4 % 757 " +
    "Revenue 12800 12.5 % 320 7400 21.0 % 186 6900 8.2 % 154 4900 33.6 % 97";
  assert.equal(isTableLikePage(table), true);
  // 正常正文：有句子，哪怕带数字也不是表格
  assert.equal(isTableLikePage("本季度公司整体收入 3.2 亿元，同比增长 18.4%。客户数达到 757 家，环比增加 12%。"), false);
  // Linux 命令速查表：短词多但几乎没有数字
  assert.equal(isTableLikePage("cd / cd ~ (home) cd Documents cd .. goes up one level pwd Show where you are ls -la List all files"), false);
  // 太短的页（签署页、封面）不判为表格
  assert.equal(isTableLikePage("签署日期： ______ 年 ____ 月 ____ 日"), false);
  // 文字层已经是 Markdown 表格：不用再花钱
  assert.equal(isTableLikePage("| 区域 | 收入 |\n| --- | --- |\n| 华东 | 12800 |\n| 华南 | 7400 |\n| 华北 | 6900 |"), false);
});

test("tablePageNumbers 按页码返回疑似页并受上限约束", () => {
  const pages = [
    { page: 1, text: "本季度公司整体收入 3.2 亿元，同比增长 18.4%。" },
    { page: 2, text: "12800 12.5 % 320 7400 21.0 % 186 6900 8.2 % 154 4900 33.6 % 97 12800 12.5 % 320" },
    { page: 3, text: "7400 21.0 % 186 6900 8.2 % 154 4900 33.6 % 97 32000 18.4 % 757 12800 12.5 % 320" },
  ];
  assert.deepEqual(tablePageNumbers(pages), [2, 3]);
  assert.deepEqual(tablePageNumbers(pages, 1), [2]);
});

test("PDF 只把疑似表格页交给视觉模型，其余页保留文字层", async () => {
  const prose = textStream("This quarterly document describes how the revenue numbers were collected and reviewed.");
  const table = textStream(
    "12800 12.5 320 7400 21.0 186 6900 8.2 154 4900 33.6 97 32000 18.4 757 12800 12.5 320",
  );
  const calls: number[] = [];
  const pages = await parsePdf(buildPdf([prose, table]), {
    convertTablePage: async (_pdfData, page) => {
      calls.push(page);
      return [
        "| 区域 | 收入 | 同比 | 客户数 |",
        "| --- | --- | --- | --- |",
        "| 华东 | 12800 | +12.5% | 320 |",
        "| 华南 | 7400 | +21.0% | 186 |",
        "| 华北 | 6900 | +8.2% | 154 |",
        "| 西部 | 4900 | +33.6% | 97 |",
        "| 合计 | 32000 | +18.4% | 757 |",
      ].join("\n");
    },
  });
  assert.deepEqual(calls, [2], "正文页不该触发视觉模型");
  assert.equal(pages.ocrUsed, false);
  assert.match(pages.pages[0].text, /quarterly document/);
  assert.equal(pages.pages[1].page, 2);
  assert.match(pages.pages[1].text, /^\| 区域 \| 收入 \|/);
});

test("表格页转换结果明显比原文字层短时，宁可保留原文也不丢正文", async () => {
  const table = textStream(
    "12800 12.5 320 7400 21.0 186 6900 8.2 154 4900 33.6 97 32000 18.4 757 12800 12.5 320",
  );
  const pages = await parsePdf(buildPdf([table]), {
    // 只输出了一个表头：视觉模型漏读正文时不能直接替换整页
    convertTablePage: async () => "| 区域 | 收入 |\n| --- | --- |",
  });
  assert.match(pages.pages[0].text, /12800 12\.5/);
});

test("表格页转换失败时保留原文字层，不让整份文档失败", async () => {
  const table = textStream("12800 12.5 320 7400 21.0 186 6900 8.2 154 4900 33.6 97 32000 18.4 757");
  const pages = await parsePdf(buildPdf([table]), {
    convertTablePage: async () => {
      throw new Error("今日模型额度已用完");
    },
  });
  assert.match(pages.pages[0].text, /12800 12\.5/);
});

test("整份没字的 PDF 走 OCR，并标记 ocrUsed", async () => {
  const { pages, ocrUsed } = await parseFile(await writeTemp("f.pdf", buildPdf(["BT ET"])), "application/pdf", {
    ocrPages: async (_pdfData, pageCount) => Array.from({ length: pageCount }, (_, index) => ({ page: index + 1, text: "识别出来的文字" })),
  });
  assert.equal(ocrUsed, true);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].text, "识别出来的文字");
});

test("「用 OCR 重新解析」跳过文字层，按页数整份识别", async () => {
  const buffer = buildPdf([textStream("This page has a perfectly fine text layer."), textStream("Second page too.")]);
  const calls: number[] = [];
  const { pages, ocrUsed } = await parseFile(await writeTemp("g.pdf", buffer), "application/pdf", {
    forceOcr: true,
    ocrPages: async (_pdfData, pageCount) => {
      calls.push(pageCount);
      return Array.from({ length: pageCount }, (_, index) => ({ page: index + 1, text: `第 ${index + 1} 页识别结果` }));
    },
  });
  assert.deepEqual(calls, [2], "强制 OCR 要一次拿到总页数");
  assert.equal(ocrUsed, true);
  assert.equal(pages.length, 2);
  assert.equal(pages[1].text, "第 2 页识别结果");
});
