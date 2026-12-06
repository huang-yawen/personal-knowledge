import { getDocumentProxy, renderPageAsImage } from "unpdf";
import { config } from "../../config";
import { currentUserId } from "../auth/context";
import { recordUsage, todayTokens } from "../usage";
import type { PageText } from "./parse";

const PROMPT =
  "请逐字识别图片中的全部文字，保持原有段落；表格用 Markdown 表格输出。只输出识别出的文字，不要任何解释。如果图片里没有文字，输出空内容。";

// 表格页：要求还原结构而不只是认字，提示词里点名「不要合并单元格、不要编造」
const TABLE_PROMPT =
  "这是一页文档的截图。请把它转成 Markdown：保留标题层级（# / ##）和列表；表格一律输出为 Markdown 表格，第一行作为表头，表头与数据行之间要有 | --- | 分隔行；单元格里的数字、单位、正负号、百分号保持原样，空的单元格留空，不要合并单元格，不要推测或补全图片里没有的内容。只输出 Markdown 正文，不要代码块包裹，不要任何解释。";

type ChatResponse = { choices?: { message?: { content?: string | null } }[]; usage?: { total_tokens?: number } };

// 模型偶尔会把整段包在 ``` 里，切片器会把围栏当成代码块，这里统一拆掉
const stripFence = (text: string) => {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```[a-zA-Z]*\n([\s\S]*?)\n?```$/);
  return (fenced ? fenced[1] : trimmed).trim();
};

const callVision = async (model: string, dataUrl: string, prompt: string): Promise<string> => {
  const response = await fetch(`${config.embedding.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.embedding.apiKey}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 4096,
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: dataUrl } },
            { type: "text", text: prompt },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) throw new Error(`OCR 请求失败（${response.status}）：${(await response.text()).slice(0, 200)}`);
  const data = (await response.json()) as ChatResponse;
  recordUsage("ocr", data.usage?.total_tokens);
  return stripFence(data.choices?.[0]?.message?.content ?? "");
};

// 识别一张图片里的文字。需要在用户上下文（runAsUser）里调用，用于额度判断和记账
export const ocrImage = async (image: Uint8Array, mime: string, prompt = PROMPT): Promise<string> => {
  if ((await todayTokens(currentUserId())) >= config.limits.dailyTokens) {
    throw new Error("今日模型额度已用完，请明天点“重试”再处理");
  }
  const dataUrl = `data:${mime};base64,${Buffer.from(image).toString("base64")}`;
  try {
    const text = await callVision(config.ocr.model, dataUrl, prompt);
    if (text) return text;
  } catch (error) {
    console.error("OCR 主模型失败，改用备用模型", error instanceof Error ? error.message : error);
  }
  // 主模型出错或返回空：用更大的备用模型再试一次，仍失败则把错误抛给上层
  return callVision(config.ocr.fallbackModel, dataUrl, prompt);
};

// 扫描件：把每页渲染成图片再 OCR。页数过多直接拒绝，不静默丢内容
export const ocrPdfPages = async (pdfData: Buffer, pageCount: number): Promise<PageText[]> => {
  if (pageCount > config.ocr.maxPdfPages) {
    throw new Error(`这是扫描版 PDF，共 ${pageCount} 页，超过 OCR 上限 ${config.ocr.maxPdfPages} 页，请拆分后再上传`);
  }
  const pdf = await getDocumentProxy(new Uint8Array(pdfData));
  const pages: PageText[] = [];
  for (let number = 1; number <= pageCount; number++) {
    const image = await renderPageAsImage(pdf, number, { canvasImport: () => import("@napi-rs/canvas"), scale: 2 });
    pages.push({ page: number, text: await ocrImage(image, "image/png") });
  }
  return pages;
};

/**
 * 单页表格还原：只把这一页渲染成图片交给视觉模型。
 *
 * 与整份 OCR 的区别是提示词和粒度：文字层能读的 PDF 只有表格页值得走视觉模型，
 * 一页一次请求的成本必须花在刀刃上（调用方用 isTableLikePage 先筛）。
 */
export const convertTablePage = async (pdfData: Buffer, pageNumber: number): Promise<string> => {
  if ((await todayTokens(currentUserId())) >= config.limits.dailyTokens) {
    throw new Error("今日模型额度已用完，表格页暂按文字层解析");
  }
  const pdf = await getDocumentProxy(new Uint8Array(pdfData));
  const image = await renderPageAsImage(pdf, pageNumber, { canvasImport: () => import("@napi-rs/canvas"), scale: 2 });
  return ocrImage(image, "image/png", TABLE_PROMPT);
};
