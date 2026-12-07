import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

/**
 * 文件内容的 SHA-256，用于「同一知识库重复上传」的去重。
 *
 * 用流式读取而不是 readFile：上传目录里可能有几十 MB 的 PDF 或图片，
 * 一次性读进内存会和大文件解析抢内存。
 */
export const sha256File = async (filePath: string): Promise<string> => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
};

// 已经在内存里的文本（笔记同步到知识库时用）
export const sha256Text = (text: string): string => createHash("sha256").update(text).digest("hex");
