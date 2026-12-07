import { readFile } from "node:fs/promises";
import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";
import { htmlToMarkdown } from "./html-md";

export type PageText = { page: number | null; text: string };

export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

// 图片类型：扩展名 → MIME（上传校验和解析共用）
export const IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

// 按文件头判断图片类型，避免只靠扩展名
export const sniffImageMime = (head: Buffer): string | null => {
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
};

// 优先按 UTF-8 解码，失败再按 GB18030，兼容国内常见的 GBK 文本文件
const decodeText = (buffer: Buffer) => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder("gb18030").decode(buffer);
  }
};

// PDF 规范允许 %PDF- 出现在前 1024 字节内；去掉它之前的多余字节，返回 null 表示不是 PDF
export const stripPdfPrefix = (buffer: Buffer): Buffer | null => {
  const index = buffer.subarray(0, 1024 + 5).indexOf("%PDF-", 0, "latin1");
  return index < 0 ? null : buffer.subarray(index);
};

// 把 pdf.js 的异常归类成用户能看懂的原因
const pdfErrorMessage = (error: unknown) => {
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (name === "PasswordException") return "PDF 已加密，请先去掉密码再上传";
  if (name === "InvalidPDFException" || name === "FormatError") return "PDF 文件已损坏或格式不受支持";
  return message;
};

// 备用方案：逐页提取，某一页出错只跳过该页，不让整份文档失败
const extractPagesTolerant = async (data: Uint8Array): Promise<PageText[]> => {
  const pdf = await getDocumentProxy(data);
  const pages: PageText[] = [];
  for (let number = 1; number <= pdf.numPages; number++) {
    try {
      const content = await (await pdf.getPage(number)).getTextContent();
      const text = content.items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : "")).join("");
      pages.push({ page: number, text });
    } catch {
      pages.push({ page: number, text: "" });
    }
  }
  return pages;
};

// 提取到的文字少于这个字符数，就认为是扫描件
const SCANNED_THRESHOLD = 30;

export type PageSignals = {
  chars: number;
  digitRatio: number;
  numericShare: number;
  sentenceRatio: number;
  structured: boolean;
};

// 表格页的文字层特征：数字多、短词多、几乎没有句号
export const pageSignals = (text: string): PageSignals => {
  const compact = text.replace(/\s/g, "");
  const tokens = text.split(/\s+/).filter(Boolean);
  const digits = (compact.match(/\d/g) ?? []).length;
  const numeric = tokens.filter((token) => /^[-+(]?[\d.,%]+[)%]?$/.test(token)).length;
  const sentences = (compact.match(/[。！？!?]/g) ?? []).length;
  return {
    chars: compact.length,
    digitRatio: compact.length === 0 ? 0 : digits / compact.length,
    numericShare: tokens.length === 0 ? 0 : numeric / tokens.length,
    sentenceRatio: compact.length === 0 ? 0 : sentences / compact.length,
    // 文字层已经是 Markdown 表格（少见，但导出型 PDF 会有），不用再花钱
    structured: (text.match(/^\s*\|.*\|/gm) ?? []).length >= 2,
  };
};

const TABLE_MIN_CHARS = 40;

/**
 * 判断一页是不是"疑似表格页"，只有疑似页才走视觉模型。
 *
 * 判定偏保守：整份 PDF 走视觉模型的成本太高（一页一次请求），
 * 宁可漏掉纯文字的对照表（文字层本来就能读），也不要为了几行列名把每页都送一遍。
 */
export const isTableLikePage = (text: string): boolean => {
  const signals = pageSignals(text);
  if (signals.chars < TABLE_MIN_CHARS) return false; // 签署页、纯标题页：太短，没有结构可还原
  if (signals.structured) return false;
  if (signals.sentenceRatio > 0.02) return false; // 有正常句子，是正文页
  return signals.digitRatio >= 0.12 || signals.numericShare >= 0.2;
};

export const tablePageNumbers = (pages: PageText[], limit = Number.POSITIVE_INFINITY): number[] =>
  pages
    .filter((page) => page.page !== null && isTableLikePage(page.text))
    .map((page) => page.page as number)
    .slice(0, limit);

// 表格页转换器：把某一页渲染成图片交给视觉模型，返回 Markdown
export type TablePageConverter = (pdfData: Buffer, page: number) => Promise<string>;

// 整份 OCR 的入口：扫描件和「用 OCR 重新解析」都走它
export type OcrPages = (pdfData: Buffer, pageCount: number) => Promise<PageText[]>;

export type ParseOptions = {
  // 用户点「用 OCR 重新解析」：跳过文字层，整份按扫描件识别
  forceOcr?: boolean;
  // 下面几个都是给单元测试注入的假实现，生产环境按需加载真实模块、不联网
  ocrPages?: OcrPages;
  ocrImage?: (buffer: Buffer, mime: string) => Promise<string>;
  convertTablePage?: TablePageConverter;
  maxTablePages?: number;
};

// 解析结果带上是否用过 OCR：OCR 出来的文字要提示用户抽查，质量评分里也要单独标注
export type ParseResult = { pages: PageText[]; ocrUsed: boolean };

type PdfParseOptions = Pick<ParseOptions, "forceOcr" | "ocrPages" | "convertTablePage" | "maxTablePages">;

const resolveOcrPages = async (options: ParseOptions): Promise<OcrPages> =>
  options.ocrPages ?? (await import("./ocr")).ocrPdfPages;

// 强制 OCR 时不需要读文字，但仍要开一次文档拿页数，顺便把加密/损坏的失败原因变成用户能懂的话
const countPdfPages = async (pdfData: Buffer) => {
  try {
    const pdf = await getDocumentProxy(new Uint8Array(pdfData));
    return pdf.numPages;
  } catch (error) {
    throw new Error(`PDF 解析失败：${pdfErrorMessage(error)}`);
  }
};

// 默认转换器：配置关闭时不加载视觉模型，连 config 都不读（单元测试环境没有环境变量）
const loadTableConverter = async (): Promise<TablePageConverter | null> => {
  try {
    const { config } = await import("../../config");
    if (!config.ocr.tablePages.enabled) return null;
    const { convertTablePage } = await import("./ocr");
    return convertTablePage;
  } catch {
    // config 在进程启动时就会校验；这里失败只可能是单元测试没注入转换器，按「不转换」处理
    return null;
  }
};

export const parsePdf = async (buffer: Buffer, options: PdfParseOptions = {}): Promise<ParseResult> => {
  const pdfData = stripPdfPrefix(buffer);
  if (!pdfData) throw new Error("PDF 解析失败：文件内容不是有效的 PDF");
  if (options.forceOcr) {
    const pageCount = await countPdfPages(pdfData);
    return { pages: await (await resolveOcrPages(options))(pdfData, pageCount), ocrUsed: true };
  }
  let pages: PageText[];
  try {
    // 每次都传拷贝：pdf.js 会转移（detach）传入的 ArrayBuffer，失败后不能再复用
    const { text } = await extractText(new Uint8Array(pdfData));
    pages = text.map((pageText, index) => ({ page: index + 1, text: pageText }));
  } catch (firstError) {
    try {
      pages = await extractPagesTolerant(new Uint8Array(pdfData));
    } catch {
      throw new Error(`PDF 解析失败：${pdfErrorMessage(firstError)}`);
    }
  }
  const chars = pages.reduce((sum, page) => sum + page.text.replace(/\s/g, "").length, 0);
  // 整份几乎没字：扫描件，整份走 OCR（逐页文本这条路拿不到内容）
  if (chars < SCANNED_THRESHOLD && pages.length > 0) {
    // OCR 依赖配置和数据库，按需加载，保证本文件能在没有环境变量的单元测试里使用
    return { pages: await (await resolveOcrPages(options))(pdfData, pages.length), ocrUsed: true };
  }

  const converter = options.convertTablePage ?? (await loadTableConverter());
  if (!converter) return { pages, ocrUsed: false };
  const limit = options.maxTablePages ?? Number.POSITIVE_INFINITY;
  for (const pageNumber of tablePageNumbers(pages, limit)) {
    const original = pages[pageNumber - 1].text;
    try {
      const markdown = (await converter(pdfData, pageNumber)).trim();
      // 视觉模型偶尔只输出表格、或者把长页截断：内容明显少掉一半就认定这次转换不可信，
      // 宁可保留结构差的文字层，也不能因为「结构化」把正文丢掉
      const kept = markdown.replace(/\s/g, "").length;
      const expected = original.replace(/\s/g, "").length;
      if (markdown && kept >= expected * 0.5) {
        pages[pageNumber - 1] = { page: pageNumber, text: markdown };
      } else if (markdown) {
        console.warn(`第 ${pageNumber} 页表格转换结果比原文字层少（${kept}/${expected} 字），保留原文字层`);
      }
    } catch (error) {
      console.warn(`第 ${pageNumber} 页表格转换失败，保留原文字层`, error instanceof Error ? error.message : error);
    }
  }
  return { pages, ocrUsed: false };
};

// PDF 按页返回并保留页码；TXT / Markdown / Word 没有页的概念，页码为 null
export const parseFile = async (filePath: string, mimeType: string, options: ParseOptions = {}): Promise<ParseResult> => {
  const buffer = await readFile(filePath);
  if (Object.values(IMAGE_MIMES).includes(mimeType)) {
    const ocrImage = options.ocrImage ?? (await import("./ocr")).ocrImage;
    return { pages: [{ page: null, text: await ocrImage(buffer, mimeType) }], ocrUsed: true };
  }
  if (mimeType === "application/pdf") return parsePdf(buffer, options);
  if (mimeType === DOCX_MIME) {
    try {
      // 转 HTML 而不是直接取纯文本：纯文本会把表格拍平成一行一个单元格、标题也只剩一行字，
      // 切片器就再也认不出「这是表格 / 这是哪一节」。转成 Markdown 后标题层级和表格都能保住
      const { value: html } = await mammoth.convertToHtml({ buffer });
      const markdown = htmlToMarkdown(html);
      if (markdown.trim()) return { pages: [{ page: null, text: markdown }], ocrUsed: false };
      // 样式奇特、转换不出结构的文档退回纯文本，别让整份文档解析失败
      const { value } = await mammoth.extractRawText({ buffer });
      return { pages: [{ page: null, text: value }], ocrUsed: false };
    } catch (error) {
      throw new Error(`Word 解析失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { pages: [{ page: null, text: decodeText(buffer) }], ocrUsed: false };
};
