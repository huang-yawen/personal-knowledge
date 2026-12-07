import type { PageText } from "./parse";

export type ParseQualityLevel = "ok" | "warn" | "bad";

/**
 * 解析质量快照。存进 documents.parse_quality，文档列表据此提示「建议重新解析」。
 *
 * 只做能算准的客观指标——字符数、每页字数、乱码占比、表格行数、标题数：
 * 猜"解析得对不对"没有意义，但"几乎没字、乱码、每页只有几十字"是能确定的坏味道。
 */
export type ParseQuality = {
  level: ParseQualityLevel;
  // 0~100，每命中一个 bad 扣 45、warn 扣 20
  score: number;
  chars: number;
  // 有页码概念的文档（PDF）才有；txt / md / docx 为 null
  pageCount: number | null;
  charsPerPage: number | null;
  tableRows: number;
  headings: number;
  ocrUsed: boolean;
  // 可以直接展示给用户的整改建议
  issues: string[];
};

const MIN_CHARS = 60;
const MIN_CHARS_PER_PAGE = 100;
const LOW_CHARS_PER_PAGE = 200;
const MAX_GARBLED_RATIO = 0.03;

// 表格行：以 | 开头结尾的行，去掉 | --- | 这种分隔行（Markdown 表格的分隔线不是数据）
const TABLE_ROW = /^\s*\|.*\|\s*$/gm;
const TABLE_DIVIDER = /^\s*\|[\s:|-]+\|\s*$/;

const countTableRows = (text: string) =>
  (text.match(TABLE_ROW) ?? []).filter((row) => !TABLE_DIVIDER.test(row)).length;

// \uFFFD 是解码失败的替换字符；控制字符出现在正文里也基本是编码坏了
const countGarbled = (text: string) => (text.match(/\uFFFD|[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g) ?? []).length;

export const assessQuality = (pages: PageText[], options: { ocrUsed: boolean }): ParseQuality => {
  const text = pages.map((page) => page.text).join("\n");
  const chars = text.replace(/\s/g, "").length;
  const pageCount = pages.some((page) => page.page !== null) ? pages.length : null;
  const charsPerPage = pageCount === null ? null : chars / pageCount;
  const issues: { level: "warn" | "bad"; text: string }[] = [];

  if (chars < MIN_CHARS) {
    issues.push({ level: "bad", text: `几乎没解析出文字（${chars} 字），可能是空文件、加密文档或整页图片` });
  }
  if (charsPerPage !== null && charsPerPage < MIN_CHARS_PER_PAGE) {
    issues.push({ level: "bad", text: `平均每页只有 ${Math.round(charsPerPage)} 字，可能是扫描件或双栏排版` });
  }
  const garbled = chars === 0 ? 0 : countGarbled(text) / chars;
  if (garbled > MAX_GARBLED_RATIO) {
    issues.push({ level: "bad", text: `${Math.round(garbled * 100)}% 的字符无法识别，可能是字体编码问题` });
  }
  if (options.ocrUsed) {
    issues.push({ level: "warn", text: "按扫描件 OCR 识别，建议抽查引用内容是否准确" });
  }
  // 每页 100~200 字：不像空文档，但比正常正文稀，常见于只解析到表格或封面的 PDF
  if (charsPerPage !== null && charsPerPage >= MIN_CHARS_PER_PAGE && charsPerPage < LOW_CHARS_PER_PAGE) {
    issues.push({ level: "warn", text: `平均每页只有 ${Math.round(charsPerPage)} 字，可能只解析到部分内容` });
  }

  const bad = issues.filter((issue) => issue.level === "bad").length;
  const warn = issues.length - bad;
  return {
    level: bad > 0 ? "bad" : warn > 0 ? "warn" : "ok",
    score: Math.max(0, Math.min(100, 100 - bad * 45 - warn * 20)),
    chars,
    pageCount,
    charsPerPage: charsPerPage === null ? null : Math.round(charsPerPage * 10) / 10,
    tableRows: countTableRows(text),
    headings: (text.match(/^#{1,6}\s+\S/gm) ?? []).length,
    ocrUsed: options.ocrUsed,
    issues: issues.map((issue) => issue.text),
  };
};

// 需要人工复核 = 不是 ok；列表里 mark 一下，失败原因也能直接当行动建议用
export const needsReview = (quality: ParseQuality) => quality.level !== "ok";
