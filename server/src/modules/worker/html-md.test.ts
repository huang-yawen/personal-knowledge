import assert from "node:assert/strict";
import { test } from "node:test";
import { htmlToMarkdown } from "./html-md";

test("标题转成 Markdown 标题层级", () => {
  const markdown = htmlToMarkdown("<h1>总览</h1><p>正文</p><h2>分项</h2><h3>细节</h3>");
  assert.equal(markdown, "# 总览\n\n正文\n\n## 分项\n\n### 细节");
});

test("表格转成 Markdown 表格，并保留每行列数", () => {
  const markdown = htmlToMarkdown(
    "<table><tr><td>区域</td><td>收入</td></tr><tr><td>华东</td><td>12800</td></tr></table>",
  );
  assert.equal(markdown, "| 区域 | 收入 |\n| --- | --- |\n| 华东 | 12800 |");
});

test("合并单元格：内容进第一格，其余补空格", () => {
  const markdown = htmlToMarkdown(
    '<table><tr><td>区域</td><td>收入</td><td>同比</td></tr><tr><td colspan="2">合计</td><td>+18.4%</td></tr></table>',
  );
  assert.equal(markdown, "| 区域 | 收入 | 同比 |\n| --- | --- | --- |\n| 合计 |  | +18.4% |");
});

test("单元格里的竖线和段落被转义，不会把表格列数弄乱", () => {
  const markdown = htmlToMarkdown("<table><tr><td>a|b</td><td><p>第一段</p><p>第二段</p></td></tr></table>");
  assert.equal(markdown, "| a\\|b | 第一段<br>第二段 |\n| --- | --- |");
});

test("嵌套列表按层级缩进，有序列表带序号", () => {
  const markdown = htmlToMarkdown("<ul><li>要点</li><li>细节<ul><li>子项</li></ul></li></ul><ol><li>第一步</li></ol>");
  assert.equal(markdown, "- 要点\n- 细节\n  - 子项\n\n1. 第一步");
});

test("代码块转成围栏代码，行内 code 保留反引号", () => {
  const markdown = htmlToMarkdown("<p>运行 <code>npm test</code></p><pre>const a = 1;\nconst b = 2;\n</pre>");
  assert.equal(markdown, "运行 `npm test`\n\n```\nconst a = 1;\nconst b = 2;\n```");
});

test("图片被丢弃（mammoth 会内联 base64），链接保留地址", () => {
  const markdown = htmlToMarkdown(
    '<p><img src="data:image/png;base64,AAAA" alt="x" />见 <a href="https://example.com/a">文档</a></p>',
  );
  assert.equal(markdown, "见 [文档](https://example.com/a)");
});

test("实体、换行与多余空行被规整", () => {
  const markdown = htmlToMarkdown("<p>a &amp; b &lt;c&gt;<br />第二行</p><p></p><p></p><p>末尾</p>");
  assert.equal(markdown, "a & b <c>\n第二行\n\n末尾");
});

test("未知容器标签不会吞掉里面的内容", () => {
  const markdown = htmlToMarkdown("<div><section><h2>标题</h2><p>正文</p></section></div>");
  assert.equal(markdown, "## 标题\n\n正文");
});
