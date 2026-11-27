// remark 插件：把以“【通用知识】”开头的段落 / 标题标成独立块，并去掉块内的 [编号]。
// 通用知识不是检索到的资料，带编号会被读成“有来源”（提示词里也要求不加编号，这里是兜底）。
type MdNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
  data?: { hProperties?: Record<string, unknown>; [key: string]: unknown };
};

// 与 lib/citations.ts 保持一致：1~2 位数字，避免把 [2024] 当引用；连编号前的空格一起删掉，免得留下“结论 。 ”
const CITATION = /[ \t]*\[(\d{1,2}(?:\s*[,，、]\s*\d{1,2})*)\]/g;

const MARK = "【通用知识】";

const BLOCK = new Set(["paragraph", "heading"]);

// 块开头的文字：一路取到第一个非空的行内内容，允许 **加粗** 之类的包一层
const leadingText = (node: MdNode): string => {
  let out = "";
  for (const child of node.children ?? []) {
    if (child.type === "text" && typeof child.value === "string") out += child.value;
    else if (child.type === "strong" || child.type === "emphasis") out += leadingText(child);
    else break;
    if (out.trim()) break;
  }
  return out;
};

const startsWithMark = (node: MdNode) => leadingText(node).trimStart().startsWith(MARK);

const stripCitations = (node: MdNode) => {
  if (!node.children) return;
  const next: MdNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string") {
      const value = child.value.replace(CITATION, "").replace(/[ \t]+$/u, "");
      if (value) next.push({ ...child, value });
      continue;
    }
    // 插件顺序变了（先跑了 remarkCitations）时，编号已经是 #cite- 链接，直接丢掉这些节点
    if (child.type === "link" && child.url?.startsWith("#cite-")) continue;
    if (child.type !== "code" && child.type !== "inlineCode" && child.type !== "image") stripCitations(child);
    next.push(child);
  }
  node.children = next;
};

// 去掉开头那个标记：前面只允许空白，标记后面紧跟的冒号、顿号也一并去掉，剩下的交给 CSS 徽标展示
const stripMarker = (node: MdNode): boolean => {
  for (const child of node.children ?? []) {
    if (child.type === "text" && typeof child.value === "string") {
      if (!child.value.trim()) {
        child.value = "";
        continue;
      }
      const index = child.value.indexOf(MARK);
      if (index < 0 || child.value.slice(0, index).trim()) return false;
      child.value = child.value.slice(index + MARK.length).replace(/^[：:、，,\s]+/u, "");
      return true;
    }
    if (child.type === "strong" || child.type === "emphasis") return stripMarker(child);
    return false;
  }
  return false;
};

const markBlock = (node: MdNode) => {
  stripCitations(node);
  const stripped = stripMarker(node);
  node.data = {
    ...node.data,
    hProperties: {
      ...(node.data?.hProperties ?? {}),
      className: "aui-md-general",
      // 标记没能完整去掉时（例如被模型拆进了加粗和正文两段），保留原文，别悄悄吞掉内容；
      // data-marked 同时决定要不要显示“通用知识”徽标，避免和正文里的标记重复
      "data-marked": stripped ? "1" : "0",
    },
  };
};

const visit = (node: MdNode) => {
  for (const child of node.children ?? []) {
    if (BLOCK.has(child.type) && startsWithMark(child)) markBlock(child);
    else visit(child);
  }
};

/**
 * remark 插件：给通用知识段落单独的样式钩子（.aui-md-general），并清掉其中的引用编号。
 * 必须排在 remarkCitations 之前：那时编号还是纯文本，才好整段删掉。
 */
export const remarkGeneralKnowledge = () => (tree: unknown) => {
  visit(tree as MdNode);
};
