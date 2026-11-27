// 回答里的引用编号：[1]、[1][2]、[1, 2] 都算。
// 与前端 src/lib/citations.ts 的规则保持一致：只认 1~2 位数字，避免把 [2024] 这类正文当成引用
const CITATION = /\[(\d{1,2}(?:\s*[,，、]\s*\d{1,2})*)\]/g;

// 模型用自身知识写的段落以这个标记开头（见 prompt.ts 的规则），前端也靠它做视觉区分
export const GENERAL_KNOWLEDGE_MARK = "【通用知识】";

// 整条回答都用通用知识时，模型被要求在开头写这句申明
const GENERAL_OPENERS = ["没有找到相关内容", "未找到相关内容", "没有检索到相关内容", "未检索到相关内容", "没有足够的信息"];

// 行首的 Markdown 修饰：列表符号、引用、标题、加粗。判断标记前先去掉，免得漏掉“- 【通用知识】”
const LINE_PREFIX = /^(?:(?:[-*+>])\s+|\d+[.)、]\s+|#{1,6}\s+|\*\*|__)+/;

// 段落里的手工换行：缩进两个空格以上才算“同一段续写”，否则按新的一行判断，
// 避免上一条是通用知识就把后面所有行都吞掉（会把真正的资料引用也一起丢掉）
const INDENT = /^[ \t]{2,}/;

const parseNumbers = (text: string) => {
  const numbers: number[] = [];
  for (const match of text.matchAll(CITATION)) {
    for (const part of match[1].split(/[,，、]/)) {
      const number = Number(part.trim());
      if (Number.isInteger(number) && number > 0) numbers.push(number);
    }
  }
  return numbers;
};

// 这一行是不是通用知识：提示词要求通用知识的段落或列表项以“【通用知识】”开头
export const isGeneralKnowledgeLine = (line: string) => line.trim().replace(LINE_PREFIX, "").trimStart().startsWith(GENERAL_KNOWLEDGE_MARK);

// 首行就是“知识库中没有找到相关内容……”时，整条回答都是通用知识。
// 这条申明本身不该带编号：带了说明模型在自相矛盾，宁可把编号当装饰丢掉，也不要给用户一个可能错的来源
const isGeneralKnowledgeAnswer = (answer: string) => {
  const first = answer.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  if (parseNumbers(first).length > 0) return false;
  const header = first.replace(LINE_PREFIX, "").trimStart();
  return GENERAL_OPENERS.some((opener) => header.includes(opener));
};

export type AnswerCitations = {
  // 通用知识之外的编号：只有这些才可能对应上本次检索到的资料，用来生成来源标签
  cited: Set<number>;
  // 通用知识段落里出现的编号数量：属于违背提示词规则，只记诊断，不当作来源
  generalKnowledgeCitations: number;
};

// 把回答分成「资料段」和「通用知识段」：通用知识段里的编号不生成来源，
// 因为那段内容不是从知识库里取的，配上编号会让用户以为有出处
export const collectAnswerCitations = (answer: string): AnswerCitations => {
  if (isGeneralKnowledgeAnswer(answer)) return { cited: new Set(), generalKnowledgeCitations: parseNumbers(answer).length };
  const cited = new Set<number>();
  let generalKnowledgeCitations = 0;
  // 通用知识段落可能换行续写：缩进的续行仍算同一段
  let continuedGeneral: boolean = false;
  for (const line of answer.split(/\r?\n/)) {
    if (!line.trim()) {
      continuedGeneral = false;
      continue;
    }
    const isMarker = isGeneralKnowledgeLine(line);
    const isContinuation: boolean = continuedGeneral && INDENT.test(line);
    if (isMarker || isContinuation) {
      generalKnowledgeCitations += parseNumbers(line).length;
    } else {
      for (const number of parseNumbers(line)) cited.add(number);
    }
    continuedGeneral = isMarker || isContinuation;
  }
  return { cited, generalKnowledgeCitations };
};
