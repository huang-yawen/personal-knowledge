// 引用编号：[1]、[1][2]、[1, 2] 都算；限制 1~2 位数字，避免把 [2024] 这类正文当成引用
const CITATION_PATTERN = /\[(\d{1,2}(?:\s*[,，、]\s*\d{1,2})*)\]/g;

// 模型用自身知识写的段落以这个标记开头（见 server 的提示词）；正文据此单独排版，不再是“来源”
export const GENERAL_KNOWLEDGE_MARK = "【通用知识】";

// 整条回答都用通用知识时，模型会在开头写这句申明
const GENERAL_OPENERS = ["没有找到相关内容", "未找到相关内容", "没有检索到相关内容", "未检索到相关内容", "没有足够的信息"];

// 行首的 Markdown 修饰：列表符号、引用、标题、加粗。判断标记前先去掉，免得漏掉“- 【通用知识】”
const LINE_PREFIX = /^(?:(?:[-*+>])\s+|\d+[.)、]\s+|#{1,6}\s+|\*\*|__)+/;

// 段落里的手工换行：缩进两个空格以上才算“同一段续写”，否则按新的一行判断
const INDENT = /^[ \t]{2,}/;

// 从一段文字里取出所有被引用的编号（按出现顺序，保留重复）
export const parseCitationNumbers = (text: string): number[] => {
  const numbers: number[] = [];
  for (const match of text.matchAll(CITATION_PATTERN)) {
    for (const part of match[1].split(/[,，、]/)) {
      const number = Number.parseInt(part.trim(), 10);
      if (Number.isInteger(number) && number > 0) numbers.push(number);
    }
  }
  return numbers;
};

// 这一行是不是通用知识：与服务端 server/src/modules/chat/citations.ts 的规则保持一致
export const isGeneralKnowledgeLine = (line: string): boolean =>
  line.trim().replace(LINE_PREFIX, "").trimStart().startsWith(GENERAL_KNOWLEDGE_MARK);

// 首行就是“知识库中没有找到相关内容……”时，整条回答都是通用知识，里面的编号不算引用
const isGeneralKnowledgeAnswer = (text: string): boolean => {
  const first = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  if (parseCitationNumbers(first).length > 0) return false;
  const header = first.replace(LINE_PREFIX, "").trimStart();
  return GENERAL_OPENERS.some((opener) => header.includes(opener));
};

// 通用知识段落里出现的编号不算引用：那段内容不是资料里的，服务端也不会为它生成来源。
// 段落里的缩进续行仍算同一段（见上面的 INDENT）
export const parseSourcedCitationNumbers = (text: string): number[] => {
  if (isGeneralKnowledgeAnswer(text)) return [];
  const numbers: number[] = [];
  let continuedGeneral: boolean = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      continuedGeneral = false;
      continue;
    }
    const isMarker = isGeneralKnowledgeLine(line);
    const isContinuation: boolean = continuedGeneral && INDENT.test(line);
    if (!isMarker && !isContinuation) numbers.push(...parseCitationNumbers(line));
    continuedGeneral = isMarker || isContinuation;
  }
  return numbers;
};

// 回答里引用了、但不在本次来源列表里的次数；用于提示「有 N 处引用无法对应资料」。
// 通用知识段落里的编号不参与统计：服务端本来就不会把它们算成来源
export const countInvalidCitations = (text: string, sources: { index: number }[]): number => {
  const valid = new Set(sources.map((source) => source.index));
  return parseSourcedCitationNumbers(text).filter((number) => !valid.has(number)).length;
};
