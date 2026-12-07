-- 解析质量分级：
-- 解析完成后记录一份质量快照，低质量文档在列表里标出来，并允许「用 OCR 重新解析」。
-- parse_quality: { level, score, chars, pageCount, charsPerPage, tableRows, headings, ocrUsed, issues[] }
-- needs_review: 是否建议人工复核（由 level 推导，单独存一列方便列表直接过滤）
-- force_ocr: 下一次处理强制走 OCR（「用 OCR 重新解析」置 1，处理成功后清零）
ALTER TABLE documents
  ADD COLUMN parse_quality JSON NULL,
  ADD COLUMN needs_review TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN force_ocr TINYINT(1) NOT NULL DEFAULT 0;
