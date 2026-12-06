import type { ChatMessage } from "../conversation/repository";

// 上一轮问题最多取这么多字：拼进检索向量里的旧问题只是用来补主语，太长反而冲淡当前问题
const MAX_PREVIOUS_CHARS = 200;

// 上一轮助手回答最多取这么多字：序数追问（“第N点展开”）需要补上下一轮的主语和语境
const MAX_PREVIOUS_ANSWER_CHARS = 400;

// 上一轮回答短于这个长度就当作没有语境：「……」这类占位、只说「好的」都没法拿去检索
const MIN_ANSWER_CHARS = 40;

// 整句只有这些词时，脱离上文根本看不懂，直接当作追问
const FOLLOW_UP_PHRASES = new Set([
  "为什么", "为啥", "怎么说", "什么意思", "啥意思", "举个例子",
  "继续", "然后呢", "接着呢", "还有呢", "还有吗", "展开", "展开说说", "详细说说",
]);

// 句子里出现这些指代或承接成分时，检索必须带上上一轮问题，否则向量里没有真正的主语。
// 排除“其它 / 其他”，它们不是代词
const REFERENCE_MARKER =
  /(?<!其)它们?|这个|那个|这些|那些|上述|刚才|上面提到|前面提到|上一[条步轮句]|第[一二三四五六七八九十\d]+[点条步种]|展开说说?|详细说说?|再说说/;

// 序数追问：明确点名上一轮回答里的某一条/点/步，需要把上一轮助手回答的语境带进检索串
const ORDINAL_FOLLOW_UP = /第[一二三四五六七八九十\d]+[点条步种]|展开(说说)?$/;

// 这个问题是不是在要求展开上一轮回答里的某一条/点
const isOrdinalFollowUp = (question: string) => ORDINAL_FOLLOW_UP.test(normalize(question));

// 去掉空白和标点，用于整句比对（"为什么？" 应该等于 "为什么"）
const normalize = (question: string) => question.replace(/[\s，。？！?!、,.;；]+/g, "");

// 这个问题是否依赖上文才能检索到对的内容
const needsContext = (question: string) => FOLLOW_UP_PHRASES.has(normalize(question)) || REFERENCE_MARKER.test(question);

const truncate = (text: string, max: number) => {
  const chars = Array.from(text.trim());
  return chars.length <= max ? chars.join("") : chars.slice(0, max).join("");
};

/**
 * 生成用于向量检索的查询串（只影响检索，发给模型的仍是用户原话和历史消息）。
 *
 * 多轮对话里的追问 —— "它有什么优点""第二点展开说说""为什么" —— 单独拿去做向量检索时
 * 没有主语，命中的基本是随机内容；这类情况下把上一轮的用户问题拼在前面，给检索补上语境。
 * 独立的完整问题原样返回，避免把上一个话题的资料带进来。
 */
export const buildRetrievalQuery = (question: string, history: ChatMessage[]): string => {
  if (!needsContext(question) || !history.length) return question;

  // 序数追问：优先拼上一轮助手回答（截断 400 字），「第N点」指的就是那段回答里的内容。
  // 回答太短（"……"、空、只说了"好的"）说明上一轮没留下可复用的语境，退回用户问题。
  if (isOrdinalFollowUp(question)) {
    const previousAssistant = history.findLast((message) => message.role === "assistant");
    const answer = previousAssistant?.content.trim() ?? "";
    if (answer.length >= MIN_ANSWER_CHARS) {
      return `${truncate(answer, MAX_PREVIOUS_ANSWER_CHARS)}\n${question}`;
    }
  }

  // 普通追问：拼上一轮用户问题（补主语）
  const previousUser = history.findLast((message) => message.role === "user");
  if (previousUser) {
    return `${truncate(previousUser.content, MAX_PREVIOUS_CHARS)}\n${question}`;
  }
  return question;
};
