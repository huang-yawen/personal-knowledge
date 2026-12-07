-- 文档元数据与范围过滤：
-- tags:      标签数组，检索时可以限定「只看某个标签」
-- doc_type:  资料类型（报告 / 论文 / 合同 …），比标签更粗的一层分类
-- effective_at: 资料生效日期（财报是季度末、合同是签署日），检索时可以按时间范围过滤
-- content_hash: 文件内容的 SHA-256，同一知识库里重复上传同一份文件不再重复切块和向量化
ALTER TABLE documents
  ADD COLUMN tags JSON NULL,
  ADD COLUMN doc_type VARCHAR(32) NULL,
  ADD COLUMN effective_at DATE NULL,
  ADD COLUMN content_hash CHAR(64) NULL,
  -- 唯一键落在 (知识库, 内容哈希)：MySQL 允许多行 NULL，所以没算哈希的老文档不受影响
  ADD UNIQUE KEY uk_documents_kb_hash (knowledge_base_id, content_hash);
