// Word 文档转 Markdown：mammoth 只能输出 HTML（纯文本提取会丢掉标题层级和表格），
// 而切片器认的是 Markdown（`#` 标题、`|` 表格）。这里做一个只覆盖 mammoth 输出范围的转换器，
// 不引第三方依赖：需要处理的标签就 h1~h6 / p / table / ul / ol / li / pre / strong / em / br / a。

type HtmlNode = { tag: string; attrs: Record<string, string>; children: (HtmlNode | string)[] };

const VOID_TAGS = new Set(["br", "hr", "img", "input", "meta", "link", "col", "wbr"]);

const decodeEntities = (text: string) =>
  text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

// 行内文本会折叠所有空白（Markdown 里换行不等于换行），pre 里的内容不走这里
const collapse = (text: string) => decodeEntities(text).replace(/[ \t\r\n]+/g, " ");

const parseAttrs = (raw: string): Record<string, string> => {
  const attrs: Record<string, string> = {};
  for (const match of raw.matchAll(/([a-zA-Z_:][-\w:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    attrs[match[1].toLowerCase()] = decodeEntities(match[3] ?? match[4] ?? match[5] ?? "");
  }
  return attrs;
};

// 宽容的 HTML 解析：mammoth 的输出是良构的，但用户自己塞进来的空白/注释不能让整份文档失败
const parseHtml = (html: string): HtmlNode => {
  const root: HtmlNode = { tag: "#root", attrs: {}, children: [] };
  const stack: HtmlNode[] = [root];
  const token = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+)/g;
  for (const match of html.matchAll(token)) {
    const [raw, tagName, rawAttrs, text] = match;
    if (text !== undefined) {
      stack[stack.length - 1].children.push(text);
      continue;
    }
    if (raw.startsWith("<!--")) continue;
    const tag = tagName.toLowerCase();
    if (raw.startsWith("</")) {
      // 找到最近的同名节点；找不到就忽略这个多余的闭合标签
      for (let index = stack.length - 1; index > 0; index--) {
        if (stack[index].tag === tag) {
          stack.length = index;
          break;
        }
      }
      continue;
    }
    const node: HtmlNode = { tag, attrs: parseAttrs(rawAttrs), children: [] };
    stack[stack.length - 1].children.push(node);
    if (!VOID_TAGS.has(tag) && !raw.trimEnd().endsWith("/>")) stack.push(node);
  }
  return root;
};

const childrenToText = (node: HtmlNode): string =>
  node.children.map((child) => (typeof child === "string" ? decodeEntities(child) : childrenToText(child))).join("");

const escapeCell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n+/g, "<br>");

const renderInline = (node: HtmlNode | string): string => {
  if (typeof node === "string") return collapse(node);
  const inner = () => node.children.map(renderInline).join("");
  switch (node.tag) {
    case "br":
      return "\n";
    case "strong":
    case "b":
      return inner().trim() ? `**${inner().trim()}**` : "";
    case "em":
    case "i":
      return inner().trim() ? `*${inner().trim()}*` : "";
    case "code":
      return `\`${childrenToText(node).trim()}\``;
    case "a": {
      const text = inner().trim();
      const href = node.attrs.href?.trim();
      // 没有文字的锚点（锚点/书签）直接丢掉，避免产出大量空链接
      return text && href && text !== href ? `[${text}](${href})` : text;
    }
    case "img":
      // mammoth 会把图片内联成 base64，塞进 Markdown 只会把切片和提示词撑爆
      return "";
    default:
      return inner();
  }
};

// 表格单元格：段落之间用 <br> 隔开；单元格里的列表拍平成「- 项」再换行
const renderCell = (cell: HtmlNode): string => {
  const parts: string[] = [];
  const walk = (node: HtmlNode | string) => {
    if (typeof node === "string") {
      const text = collapse(node);
      if (text.trim()) parts.push(text);
      return;
    }
    if (node.tag === "p" || node.tag === "li") {
      const text = node.children.map(renderInline).join("").trim();
      if (text) parts.push(text);
      return;
    }
    if (node.tag === "br") {
      parts.push("<br>");
      return;
    }
    if (node.tag === "table") return;
    node.children.forEach(walk);
  };
  cell.children.forEach(walk);
  return escapeCell(parts.join("<br>").replace(/(<br>)+/g, "<br>").trim());
};

type Cell = { text: string; colspan: number };

const collectRows = (node: HtmlNode): Cell[][] => {
  const rows: Cell[][] = [];
  const visit = (current: HtmlNode) => {
    for (const child of current.children) {
      if (typeof child === "string") continue;
      if (child.tag === "tr") {
        const cells: Cell[] = [];
        for (const cell of child.children) {
          if (typeof cell === "string" || (cell.tag !== "td" && cell.tag !== "th")) continue;
          cells.push({ text: renderCell(cell), colspan: Math.max(1, Math.min(6, Number(cell.attrs.colspan) || 1)) });
        }
        if (cells.length > 0) rows.push(cells);
      } else if (child.tag === "thead" || child.tag === "tbody" || child.tag === "tfoot") {
        visit(child);
      }
    }
  };
  visit(node);
  return rows;
};

const renderTable = (node: HtmlNode): string => {
  const rows = collectRows(node);
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => row.reduce((sum, cell) => sum + cell.colspan, 0)));
  if (width === 0) return "";
  // 合并单元格：内容放第一格，其余补空格，保证每行列数一致（Markdown 表格不允许缺列）
  const cells = rows.map((row) => {
    const values: string[] = [];
    for (const cell of row) {
      values.push(cell.text);
      for (let index = 1; index < cell.colspan; index++) values.push("");
    }
    while (values.length < width) values.push("");
    return values;
  });
  // Word 表格没有表头，用第一行当 Markdown 表头（表格语义不丢，行数也不丢）
  const [header, ...body] = cells;
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...body.map((row) => `| ${row.join(" | ")} |`),
  ];
  return lines.join("\n");
};

const renderList = (node: HtmlNode, depth: number): string => {
  const ordered = node.tag === "ol";
  const items: string[] = [];
  let index = Number(node.attrs.start) || 1;
  for (const child of node.children) {
    if (typeof child === "string" || child.tag !== "li") continue;
    const textParts: string[] = [];
    const nested: string[] = [];
    for (const item of child.children) {
      if (typeof item === "string") {
        textParts.push(collapse(item));
      } else if (item.tag === "ul" || item.tag === "ol") {
        nested.push(renderList(item, depth + 1));
      } else if (item.tag === "p") {
        textParts.push(item.children.map(renderInline).join(""));
      } else {
        textParts.push(renderInline(item));
      }
    }
    const text = textParts.join("").replace(/\s+/g, " ").trim();
    if (!text && nested.length === 0) continue;
    const marker = ordered ? `${index}. ` : "- ";
    const indent = "  ".repeat(depth);
    const hanging = indent + " ".repeat(marker.length);
    const body = (text || "").replace(/\n/g, `\n${hanging}`);
    items.push(`${indent}${marker}${body}${nested.length > 0 ? `\n${nested.join("\n")}` : ""}`);
    index += 1;
  }
  return items.join("\n");
};

const renderBlock = (node: HtmlNode | string): string => {
  if (typeof node === "string") {
    const text = collapse(node).trim();
    return text;
  }
  switch (node.tag) {
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6": {
      const text = node.children.map(renderInline).join("").replace(/\s+/g, " ").trim();
      return text ? `${"#".repeat(Number(node.tag[1]))} ${text}` : "";
    }
    case "p": {
      const text = node.children.map(renderInline).join("").trim();
      return text;
    }
    case "pre": {
      const code = childrenToText(node).replace(/\r\n?/g, "\n").replace(/\n+$/, "");
      return code.trim() ? "```\n" + code + "\n```" : "";
    }
    case "table":
      return renderTable(node);
    case "ul":
    case "ol":
      return renderList(node, 0);
    case "blockquote": {
      const inner = renderBlocks(node.children);
      return inner
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n");
    }
    case "hr":
      return "---";
    case "img":
      return "";
    default:
      // div / section / 未知标签：按块继续往下渲染
      return renderBlocks(node.children);
  }
};

const renderBlocks = (children: (HtmlNode | string)[]): string => {
  const blocks: string[] = [];
  for (const child of children) {
    const block = renderBlock(child).trim();
    if (block) blocks.push(block);
  }
  return blocks.join("\n\n");
};

/**
 * mammoth 的 HTML → Markdown。
 * 只做切片器用得上的结构：标题层级、表格、列表、代码块；样式（颜色/字号）不保留。
 */
export const htmlToMarkdown = (html: string): string =>
  renderBlocks(parseHtml(html).children)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
