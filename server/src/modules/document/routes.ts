import { randomUUID } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import type { ResultSetHeader, RowDataPacket } from "mysql2";
import { config } from "../../config";
import { pool } from "../../db";
import { parseId } from "../knowledge-base/routes";
import { recordActivity } from "../activity/repository";
import { removeDocument } from "./remove";
import { sha256File } from "./digest";
import { parseMetadataPatch, payloadMetadata, toMetadata } from "./metadata";
import { enqueue } from "../worker/queue";
import { setDocumentPayload } from "../rag/qdrant";
import { DOCX_MIME, IMAGE_MIMES, sniffImageMime, stripPdfPrefix } from "../worker/parse";
import type { ParseQuality } from "../worker/quality";
import { currentUserId, type AuthedRequest } from "../auth/context";

// 只信扩展名，MIME 由服务端按扩展名确定，不使用客户端传来的值
const fileTypes: Record<string, { label: string; mime: string }> = {
  ".pdf": { label: "PDF", mime: "application/pdf" },
  ".txt": { label: "TXT", mime: "text/plain" },
  ".md": { label: "MD", mime: "text/markdown" },
  ".docx": { label: "DOCX", mime: DOCX_MIME },
  ...Object.fromEntries(Object.entries(IMAGE_MIMES).map(([ext, mime]) => [ext, { label: "图片", mime }])),
};

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type DocumentRow = RowDataPacket & {
  id: number;
  knowledgeBaseId: number;
  name: string;
  mimeType: string;
  sizeBytes: number;
  status: string;
  errorMessage: string | null;
  sourceNoteId: number | null;
  summary: string | null;
  suggestedQuestions: string[] | null;
  parseQuality: ParseQuality | null;
  needsReview: number;
  // 元数据：tags 是 JSON 列（mysql2 会解析成数组），effective_at 用 DATE_FORMAT 取成 YYYY-MM-DD
  tags: string[] | null;
  docType: string | null;
  effectiveAt: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const documentColumns = `id, knowledge_base_id AS knowledgeBaseId, original_name AS name, mime_type AS mimeType,
  size_bytes AS sizeBytes, status, error_message AS errorMessage, source_note_id AS sourceNoteId, summary, suggested_questions AS suggestedQuestions, parse_quality AS parseQuality, needs_review AS needsReview, tags, doc_type AS docType, DATE_FORMAT(effective_at, '%Y-%m-%d') AS effectiveAt, created_at AS createdAt, updated_at AS updatedAt`;

// 能按 OCR 重新解析的类型：PDF 和图片（Word / 文本本来就有文字层，重解析没有意义）
const canOcrReparse = (mimeType: string) => mimeType === "application/pdf" || Object.values(IMAGE_MIMES).includes(mimeType);

const knowledgeBaseExists = async (id: number) => {
  const [rows] = await pool.query<RowDataPacket[]>("SELECT id FROM knowledge_bases WHERE id = ? AND user_id = ?", [
    id,
    currentUserId(),
  ]);
  return rows.length > 0;
};

// 文件落盘到 uploads/<用户>/<知识库>/，磁盘上用随机名，原始文件名只存数据库
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => {
      const dir = path.join(config.uploadDir, String((req as AuthedRequest).userId), String(req.params.id));
      mkdir(dir, { recursive: true }).then(
        () => cb(null, dir),
        (error: Error) => cb(error, dir),
      );
    },
    filename: (_req, file, cb) => cb(null, randomUUID() + path.extname(file.originalname).toLowerCase()),
  }),
  limits: { fileSize: config.maxFileBytes, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext in fileTypes) cb(null, true);
    else cb(new HttpError(400, "仅支持 PDF、Word（.docx）、图片（png / jpg / webp）、TXT、Markdown 文件"));
  },
});

const receiveFile = (req: Request, res: Response) =>
  new Promise<void>((resolve, reject) => {
    upload.single("file")(req, res, (error: unknown) => (error ? reject(error) : resolve()));
  });

// 删除已落盘但最终被拒绝的文件
const discard = (file: Express.Multer.File) => rm(file.path, { force: true });

export const documentRouter = Router();

documentRouter.get("/knowledge-bases/:id/documents", async (req, res) => {
  const kbId = parseId(req.params.id);
  if (!kbId || !(await knowledgeBaseExists(kbId))) {
    res.status(404).json({ error: "知识库不存在" });
    return;
  }
  const [rows] = await pool.query<DocumentRow[]>(
    `SELECT ${documentColumns} FROM documents WHERE knowledge_base_id = ? AND user_id = ? ORDER BY created_at DESC, id DESC`,
    [kbId, currentUserId()],
  );
  res.json(rows);
});

documentRouter.post("/knowledge-bases/:id/documents", async (req, res) => {
  const kbId = parseId(req.params.id);
  if (!kbId || !(await knowledgeBaseExists(kbId))) {
    res.status(404).json({ error: "知识库不存在" });
    return;
  }
  const [count] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS total FROM documents WHERE knowledge_base_id = ?", [
    kbId,
  ]);
  if (Number(count[0].total) >= config.maxDocsPerKnowledgeBase) {
    res.status(409).json({ error: `每个知识库最多 ${config.maxDocsPerKnowledgeBase} 个文件` });
    return;
  }

  try {
    await receiveFile(req, res);
  } catch (error) {
    if (error instanceof multer.MulterError) {
      const message =
        error.code === "LIMIT_FILE_SIZE"
          ? `文件不能超过 ${config.maxFileBytes / 1024 / 1024}MB`
          : "请使用 file 字段上传单个文件";
      res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: message });
      return;
    }
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    throw error;
  }

  const file = req.file;
  if (!file) {
    res.status(400).json({ error: "请选择要上传的文件" });
    return;
  }

  // 每用户的文档数和总存储配额（含笔记生成的文档）
  const [quota] = await pool.query<RowDataPacket[]>(
    "SELECT COUNT(*) AS docs, COALESCE(SUM(size_bytes), 0) AS bytes FROM documents WHERE user_id = ?",
    [currentUserId()],
  );
  const overDocs = Number(quota[0].docs) >= config.limits.maxDocsPerUser;
  const overBytes = Number(quota[0].bytes) + file.size > config.limits.maxBytesPerUser;
  if (overDocs || overBytes) {
    await discard(file);
    res.status(409).json({
      error: overDocs
        ? `每个账号最多 ${config.limits.maxDocsPerUser} 份文档`
        : `每个账号文件总量最多 ${config.limits.maxBytesPerUser / 1024 / 1024}MB`,
    });
    return;
  }

  const ext = path.extname(file.originalname).toLowerCase();
  if (ext in IMAGE_MIMES) {
    // 图片要 OCR，单张上限更小；并按文件头确认真的是图片，且与扩展名对应的类型一致
    const handle = await open(file.path, "r");
    const header = Buffer.alloc(16);
    await handle.read(header, 0, header.length, 0);
    await handle.close();
    if (file.size > config.ocr.maxImageBytes || sniffImageMime(header) !== IMAGE_MIMES[ext]) {
      await discard(file);
      const tooBig = file.size > config.ocr.maxImageBytes;
      res.status(tooBig ? 413 : 400).json({
        error: tooBig ? `图片不能超过 ${config.ocr.maxImageBytes / 1024 / 1024}MB` : "文件内容不是有效的图片，或与扩展名不符",
      });
      return;
    }
  }
  if (ext === ".pdf" || ext === ".docx") {
    // 扩展名可以伪造，再检查文件头：PDF 的 %PDF- 可出现在前 1024 字节内，docx 是 zip，以 PK 开头
    const handle = await open(file.path, "r");
    const header = Buffer.alloc(1029);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    await handle.close();
    const head = header.subarray(0, bytesRead);
    const valid = ext === ".pdf" ? stripPdfPrefix(head) !== null : head.subarray(0, 2).toString("latin1") === "PK";
    if (!valid) {
      await discard(file);
      res.status(400).json({ error: ext === ".pdf" ? "文件内容不是有效的 PDF" : "文件内容不是有效的 Word（.docx）文档" });
      return;
    }
  }

  // multer 把文件名按 latin1 解码，中文会乱码，这里还原成 UTF-8
  const originalName = Buffer.from(file.originalname, "latin1").toString("utf8");

  // 内容去重：同一知识库里已经有一份字节完全相同的文件就不再切块、向量化。
  // 这里必须在上传时就挡住——重复导入一份大 PDF 的代价是重新解析 + 重新嵌入
  let contentHash: string;
  try {
    contentHash = await sha256File(file.path);
  } catch (error) {
    await discard(file);
    throw error;
  }
  const [duplicates] = await pool.query<RowDataPacket[]>(
    "SELECT id, original_name AS name FROM documents WHERE user_id = ? AND knowledge_base_id = ? AND content_hash = ? LIMIT 1",
    [currentUserId(), kbId, contentHash],
  );
  const duplicate = duplicates[0];
  if (duplicate) {
    await discard(file);
    res.status(409).json({
      error: `这个文件的内容与知识库里的《${duplicate.name as string}》完全相同，已跳过（如要更新请先删除旧文档）`,
      duplicateId: duplicate.id,
    });
    return;
  }

  try {
    const [result] = await pool.query<ResultSetHeader>(
      `INSERT INTO documents (user_id, knowledge_base_id, original_name, stored_path, mime_type, size_bytes, content_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        currentUserId(),
        kbId,
        originalName,
        path.relative(config.uploadDir, file.path),
        fileTypes[ext].mime,
        file.size,
        contentHash,
      ],
    );
    const [created] = await pool.query<DocumentRow[]>(`SELECT ${documentColumns} FROM documents WHERE id = ?`, [
      result.insertId,
    ]);
    await recordActivity(currentUserId(), "doc_uploaded", originalName, result.insertId);
    enqueue(result.insertId);
    res.status(201).json(created[0]);
  } catch (error) {
    // 入库失败时不留下孤立文件
    await discard(file);
    // 并发上传同一份文件时唯一键会拦下来（上面的查询挡不住这种竞态），对用户来说还是「已存在」
    if ((error as { code?: string } | null)?.code === "ER_DUP_ENTRY") {
      res.status(409).json({ error: "这个文件的内容已经在知识库里了，已跳过" });
      return;
    }
    throw error;
  }
});

documentRouter.delete("/documents/:id", async (req, res) => {
  const id = parseId(req.params.id);
  if (!id || !(await removeDocument(id))) {
    res.status(404).json({ error: "文档不存在" });
    return;
  }
  res.status(204).end();
});

// 阅读视图：返回文档信息和全部分块（按原文顺序），引用卡片靠 chunk id 定位到其中一段
documentRouter.get("/documents/:id/chunks", async (req, res) => {
  const id = parseId(req.params.id);
  const [docs] = id
    ? await pool.query<DocumentRow[]>(`SELECT ${documentColumns} FROM documents WHERE id = ? AND user_id = ?`, [
        id,
        currentUserId(),
      ])
    : [[]];
  if (!id || docs.length === 0) {
    res.status(404).json({ error: "文档不存在" });
    return;
  }
  const [chunks] = await pool.query<RowDataPacket[]>(
    `SELECT id, chunk_index AS chunkIndex, content, page_number AS page
     FROM document_chunks WHERE document_id = ? AND user_id = ? ORDER BY chunk_index`,
    [id, currentUserId()],
  );
  res.json({ document: docs[0], chunks });
});

// 当前用户用过的全部标签及数量，给对话页的检索范围面板做可选项。
// 标签总量很少（每人几份到几十份文档），在内存里聚合比写 JSON_TABLE 的 SQL 更好读
documentRouter.get("/documents/tags", async (_req, res) => {
  const [rows] = await pool.query<RowDataPacket[]>(
    "SELECT tags FROM documents WHERE user_id = ? AND tags IS NOT NULL",
    [currentUserId()],
  );
  const counts = new Map<string, number>();
  for (const row of rows) {
    for (const tag of Array.isArray(row.tags) ? (row.tags as string[]) : []) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  res.json(
    [...counts]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)),
  );
});

// 重试：失败的文档重新排队；低质量文档可以带 mode=ocr，跳过文字层按扫描件重新解析
documentRouter.post("/documents/:id/retry", async (req, res) => {
  const id = parseId(req.params.id);
  const [rows] = id
    ? await pool.query<DocumentRow[]>("SELECT id, mime_type AS mimeType, status FROM documents WHERE id = ? AND user_id = ?", [
        id,
        currentUserId(),
      ])
    : [[]];
  if (!id || rows.length === 0) {
    res.status(404).json({ error: "文档不存在" });
    return;
  }
  const doc = rows[0];
  const mode = req.body?.mode === "ocr" ? "ocr" : "text";
  if (mode === "ocr" && !canOcrReparse(doc.mimeType)) {
    res.status(400).json({ error: "只有 PDF 和图片可以按 OCR 重新解析" });
    return;
  }
  // 普通重试只对失败文档；OCR 重解析的典型场景是「解析完了但质量差」，所以已完成也允许
  const allowed = mode === "ocr" ? doc.status === "done" || doc.status === "failed" : doc.status === "failed";
  if (!allowed) {
    res.status(409).json({ error: mode === "ocr" ? "只有已完成或已失败的文档可以重新解析" : "文档不是失败状态" });
    return;
  }
  await pool.query("UPDATE documents SET status = 'pending', error_message = NULL, force_ocr = ? WHERE id = ? AND user_id = ?", [
    mode === "ocr" ? 1 : 0,
    id,
    currentUserId(),
  ]);
  enqueue(id);
  const [updated] = await pool.query<DocumentRow[]>(`SELECT ${documentColumns} FROM documents WHERE id = ?`, [id]);
  res.json(updated[0]);
});

// 修改文档信息：名称、标签、资料类型、生效日期。
// 只改显示名称（original_name），磁盘上的随机文件名不变；已保存的引用快照保持当时的名字
documentRouter.patch("/documents/:id", async (req, res) => {
  const id = parseId(req.params.id);
  const body = (typeof req.body === "object" && req.body !== null ? req.body : {}) as Record<string, unknown>;
  const patch = parseMetadataPatch(body);
  if (typeof patch === "string") {
    res.status(400).json({ error: patch });
    return;
  }

  // 名称是可选的：只想改标签 / 类型 / 日期时不用带上名字
  let name: string | undefined;
  if (body.name !== undefined) {
    name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 255) {
      res.status(400).json({ error: "名称不能为空，且不超过 255 个字符" });
      return;
    }
  }
  const changesMetadata = patch.tags !== undefined || patch.docType !== undefined || patch.effectiveAt !== undefined;
  if (name === undefined && !changesMetadata) {
    res.status(400).json({ error: "没有要更新的内容" });
    return;
  }

  const [rows] = id
    ? await pool.query<RowDataPacket[]>("SELECT id, source_note_id AS sourceNoteId FROM documents WHERE id = ? AND user_id = ?", [
        id,
        currentUserId(),
      ])
    : [[]];
  if (!id || rows.length === 0) {
    res.status(404).json({ error: "文档不存在" });
    return;
  }
  // 来自笔记的文档名称跟随笔记标题，在这里改会在下次同步时被覆盖
  if (name !== undefined && rows[0].sourceNoteId !== null) {
    res.status(409).json({ error: "来自笔记的文档请在笔记里修改标题" });
    return;
  }

  const sets: string[] = [];
  const params: unknown[] = [];
  if (name !== undefined) {
    sets.push("original_name = ?");
    params.push(name);
  }
  if (patch.tags !== undefined) {
    sets.push("tags = ?");
    // 空数组存 NULL：没标签和空标签在检索里都应该等价于「不在任何标签分组」
    params.push(patch.tags.length > 0 ? JSON.stringify(patch.tags) : null);
  }
  if (patch.docType !== undefined) {
    sets.push("doc_type = ?");
    params.push(patch.docType);
  }
  if (patch.effectiveAt !== undefined) {
    sets.push("effective_at = ?");
    params.push(patch.effectiveAt);
  }
  await pool.query(`UPDATE documents SET ${sets.join(", ")} WHERE id = ? AND user_id = ?`, [...params, id, currentUserId()]);

  const [updated] = await pool.query<DocumentRow[]>(`SELECT ${documentColumns} FROM documents WHERE id = ?`, [id]);
  const document = updated[0];

  // 向量库里的 payload 是 MySQL 的副本，改完要同步过去，否则新的标签过滤不到这份文档。
  // 同步失败不回滚元数据：MySQL 是事实来源，检索时 SQL 还会再按条件过滤一次；
  // 但向量路会暂时用旧标签召回，所以要留下明确的日志
  if (changesMetadata) {
    const metadata = toMetadata(document);
    await setDocumentPayload(id, payloadMetadata(metadata)).catch((error: unknown) =>
      console.error(`文档 ${id} 的元数据已保存，但同步向量库失败，标签/日期过滤可能暂时不生效`, error),
    );
  }
  res.json(document);
});
