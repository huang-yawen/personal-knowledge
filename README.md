# Personal Knowledge

个人知识库平台：导入资料 → 建立可检索知识库 → 基于资料问答 → 沉淀笔记。

## 当前状态

- 前后端已全部接入真实数据：工作台、AI 对话、我的知识库、我的笔记、个人中心（账号、AI 设置、使用统计、数据导出与账号删除）。
- 多用户：用户名 + 密码登录，注册需要一次性邀请码；每个用户的数据相互隔离。
- 每用户有限流与每日 token 额度、文档数与存储量配额（默认值见 `server/.env.example`）。

## 在线演示

https://knowledge.myelowen.fun 可以用演示账号直接登录：

| 用户名 | 密码 |
| --- | --- |
| `demo` | `demo-readonly` |

演示账号的知识库里就是本仓库的 README、DESIGN、TODO 三份文档，可以直接问「这个项目的向量检索用的是什么」，回答会带上出处。

它是**只读**的：可以浏览知识库、提问、看引用；上传、删除、改名、改设置一律返回 403，每日模型额度也单独设了上限（默认 3 万 token），避免被拿去烧额度。

需要用自己账号时，第一个注册的账号自动成为管理员，之后通过邀请码注册：`cd server && npm run invite`。

## 界面

| 工作台 | AI 对话（严格模式：资料不足时明确拒答，不编造） |
| --- | --- |
| ![工作台](docs/screenshots/dashboard.png) | ![AI 对话](docs/screenshots/chat.png) |
| **我的知识库**（文档处理状态、上传、重命名、重试） | **阅读抽屉**（按分块展示原文，可定位到被引用的片段） |
| ![我的知识库](docs/screenshots/knowledge.png) | ![阅读抽屉](docs/screenshots/reader.png) |
| **我的笔记**（Markdown 编辑 + AI 辅助） | |
| ![我的笔记](docs/screenshots/notes.png) | |

## 技术栈

- 前端：React 19 + TypeScript + Vite + Tailwind CSS 4 + shadcn/ui（Base UI）+ assistant-ui + zustand + react-router
- 后端（`server/`）：Express 5 + MySQL + Qdrant；Embedding 走 OpenAI 兼容接口，对话模型为 DeepSeek

## 开发

```bash
pnpm install
pnpm dev      # 启动开发服务器
pnpm build    # 类型检查并构建
pnpm lint     # oxlint 检查
pnpm test     # 前端单元测试（vitest，只跑纯逻辑，不需要浏览器）
```

提交到 `main` 或发起 PR 后，GitHub Actions（`.github/workflows/ci.yml`）会自动执行前端 lint/test/build 与后端 typecheck/test。

## 后端

需要本地可用的 MySQL 与 Qdrant。

```bash
cd server
cp .env.example .env   # 填写数据库、模型服务密钥、Qdrant 地址
npm install
npm run migrate        # 执行 server/migrations 下的迁移（含建库）
npm run dev            # 启动后端（tsx watch）
npm run typecheck      # 后端类型检查
npm test               # 单元测试（Node 自带 test runner）
```

账号相关脚本（在 `server/` 下运行）：

```bash
npm run invite                              # 生成一个一次性邀请码；第一个注册的账号自动成为管理员
npm run reset-password -- <用户名> <新密码>   # 重置密码（8 到 128 位），并使该账号已有登录失效
npm run reindex                             # 按数据库中的分块重建 Qdrant 向量（迁移、恢复备份后使用，会消耗 Embedding 额度）
```

`.env` 含密钥，不要提交到版本库。前端开发服务器通过 `/api` 访问后端（`vite.config.ts` 中 `changeOrigin` 必须为 false，否则后端的同源校验会拒绝登录）。

### 文档解析

| 格式 | 读取方式 | 切片器看到的内容 |
| --- | --- | --- |
| PDF（文字层） | 逐页提取文字、保留页码；疑似表格页额外转 Markdown 表格 | 每页一段文本，引用能定位到页码 |
| PDF（扫描件） | 整份去空白后不足 30 字时，逐页渲染成图片走视觉模型 | 每页一段识别文本 |
| Word | `mammoth` 转 HTML → 自带转换器转 Markdown | `#` 标题层级 + Markdown 表格 + 列表 |
| Markdown / TXT | 直接读，UTF-8 失败回退 GB18030 | 原文 |
| 图片（png/jpg/webp） | 视觉模型识别 | 一段文本，页码为空 |

**Word 不再直接取纯文本。** `mammoth.extractRawText` 会把表格拍平成「一行一个单元格」、标题也只剩一行字，切片器既认不出表格、也不知道这段属于哪一节：

```text
旧（extractRawText）                     现在（convertToHtml → Markdown）
区域                                      ## 分区域收入
收入                                      | 区域 | 收入 | 同比 | 客户数 |
同比                                      | --- | --- | --- | --- |
客户数                                    | 华东 | 12800 | +12.5% | 320 |
华东                                      | 华南 | 7400  | +21.0% | 186 |
12800                                     | 华北 | 6900  |  +8.2% | 154 |
```

表头和数据行对不上就没法答题。现在表格会切成 `kind=table` 的独立块，命中后引用能回到「2026 Q2 经营简报 > 分区域收入」这个标题路径。合并单元格取内容放第一格、其余补空，单元格里的 `|` 转义，保证 Markdown 表格列数不乱。

**PDF 表格页单独还原。** 文字层里的表格通常是一堆数字和短词、几乎没有句号，靠字符顺序猜列对应关系并不可靠；这类页会单独渲染成图片，用「转成 Markdown 表格、不要合并单元格、不要编造」的提示词交给视觉模型（`server/src/modules/worker/parse.ts` 的 `isTableLikePage`）。判定刻意保守：只对「数字密度 ≥ 12% 且几乎没有句子」的页触发，正文页和纯文字对照表不调模型——一页一次请求，整份走视觉模型的成本不能接受。可控项：`OCR_TABLE_PAGES=false` 关闭，`OCR_TABLE_MAX_PAGES`（默认 5）限制单份文档最多还原几页。转换失败或额度用完时保留原文字层，不影响整份文档入库。

切片策略版本已升到 `v3`，旧 Word 文档要拿到新的结构化解析需要 `npm run rechunk`（会重新解析、重新向量化，消耗 Embedding 额度）。

**解析质量分级。** 解析完成后会算一份质量快照存进 `documents.parse_quality`（字符数、每页字数、乱码占比、表格行数、标题数、是否走过 OCR），并按下面的规则决定要不要在文档列表里标黄：

| 判定 | 触发条件 |
| --- | --- |
| 差（`bad`，扣 45 分） | 全文不足 60 字；平均每页不足 100 字（扫描件、双栏）；乱码字符超过 3% |
| 留意（`warn`，扣 20 分） | 走过 OCR（提示抽查引用）；平均每页 100~200 字（可能只解析到部分内容） |

被标记的文档在列表里显示提示文案和「用 OCR 重新解析」按钮（`POST /documents/:id/retry` 带 `{"mode":"ocr"}`，落库为 `force_ocr=1`，成功后清零）。只有 PDF 和图片有这个按钮——Word / 文本本来就有文字层，重解析没有意义；已完成的文档可以直接 OCR 重解析，普通 `retry` 仍然只对失败文档开放。迁移 `022_parse_quality.sql` 之前解析的文档 `parse_quality` 为 `null`，列表里不显示提示，需要重新上传或跑 `npm run rechunk` 才会补齐。

### 文档元数据与范围过滤

知识库范围只能回答「在哪些资料里找」，回答不了「只看 2026 年第一季度的财报」。迁移 `023_document_metadata.sql` 给 `documents` 加了四项：

| 字段 | 取值范围 | 用途 |
| --- | --- | --- |
| `tags` | 最多 8 个，每个 ≤ 24 字 | 自由分类，检索时命中任意一个即可 |
| `doc_type` | 报告 / 论文 / 合同 / 规范 / 手册 / 其他 | 比标签粗一层；固定列表是为了能稳定筛选，自由输入会变成「报告」「汇报」「report」三份 |
| `effective_at` | `YYYY-MM-DD` | 资料**生效**日期（财报是季度末、合同是签署日），不是上传时间 |
| `content_hash` | 文件内容的 SHA-256 | 同一知识库里重复上传不再切块和向量化 |

在知识库的文档行点「资料信息」（滑块图标）就能填这三项，列表里直接显示成小标签和日期；对话页工具栏的「筛选」按标签、类型和日期区间限定检索范围，按钮上的数字表示生效了几项条件。

**过滤必须两路都下推。** 向量路在 Qdrant 里按 payload 过滤，关键词路在 MySQL 里按 `documents` 过滤。只过滤一路的后果是：向量路已经排除了范围外的分块，关键词路又把它们捞回来，RRF 融合后照样进提示词。两条路径的条件分别由 `server/src/modules/rag/filters.ts` 的 `qdrantFilterConditions` / `sqlFilterConditions` 生成，语义完全一致：标签和类型是「任一命中」（多选是「或」），日期是闭区间。`effective_at` 在 payload 里存成 `20260101` 这样的整数，因为 Qdrant 的 range 过滤只支持数值。

Qdrant 里的元数据是 MySQL 的副本：改标签时会同步 payload（`setDocumentPayload`），同步失败只记日志不回滚——MySQL 是事实来源，取正文时 SQL 还会再按条件过滤一次兜底，代价是向量路可能暂时用旧标签召回。payload 索引（`tags` / `doc_type` 用 keyword，`effective_at` 用 integer）在启动时补齐，已有集合不用重建。

**重复上传直接挡住**：上传时算 SHA-256，同一知识库里已存在相同内容就返回 `409`（「这个文件的内容与知识库里的《xxx》完全相同」），不再解析、不再嵌入。唯一键是 `(knowledge_base_id, content_hash)`，换一个知识库上传同一份文件仍然允许；并发上传靠唯一键兜底，转成同样的 409 文案。笔记「加入知识库」用同一套哈希（内容为 `# 标题 + 正文`），撞上时会提示「已有一份内容完全相同的文档」。

**老数据要补两样**：迁移前上传的文档 `content_hash` 为 `null`（再上传一次同文件才会被识别为重复），向量 payload 里也没有这三个字段（按标签过滤时它们不会被命中）。跑一次 `npm run reindex` 可以补 payload（只重算向量和 payload，不重新解析），`npm run rechunk` 则连解析和切片一起重做。

接口：

```text
PATCH /api/documents/:id      { name?, tags?, docType?, effectiveAt? }   只传要改的；null / 空串表示清空
GET   /api/documents/tags     → [{ tag, count }]                         对话页筛选面板的选项
POST  /api/rag/search         { query, filters: { tags, docTypes, from, to } }
POST  /api/chat               { messages, knowledgeBaseIds, filters: { … } }
```

问答时的筛选会写进 `messages.retrieval_meta.filters`，回放坏例时能区分「库里没有」和「被筛选条件排除了」。

### 检索调优

问答的检索结果有两个可调点：

- **多轮追问**：`"它有什么优点"`、`"第二点展开说说"` 这类脱离上文没有主语的问题，会先把上一轮的用户提问拼进检索查询（`server/src/modules/rag/query.ts`）。序数追问（`"第二点展开说说"`）例外——它指的是上一轮**回答**里的第 N 条，所以拼的是回答正文（截 400 字）；回答太短（`"……"`、空、只说了「好的」）时退回用户问题。只影响检索，发给模型的仍是用户原话。
- **相似度下限** `RETRIEVAL_MIN_SCORE`：低于该分数的资料不会进入提示词，`0` 表示不过滤。

标定方法：问答日志（`journalctl -u personal-knowledge -o cat | grep '"event":"chat"'`）每条都有 `scores`（本次实际分数）、`hits`（进入提示词的条数）、`candidates`（检索命中数）、`filtered`（被下限丢弃的条数）。拿几个你已知「库里确实没有」和「库里确实有」的问题各问一次，把下限定在两组分数之间。也可以直接调检索接口对比：

```bash
curl -s localhost:3001/api/rag/search -H 'Content-Type: application/json' \
  -d '{"query":"你的问题","minScore":0}'   # minScore 传 0 可关掉过滤，看完整分数
```

#### 精排（rerank）

向量召回只保证「语义相近」，不保证「能回答这个问题」。开启精排后，会先召回一批候选（默认 `max(topK×4, 20)`，上限 50），再用 cross-encoder 逐条判断相关性，只把过线的交给模型。

启用方式（`server/.env`）：

```ini
RERANK_ENABLED=true
RERANK_MIN_SCORE=0.1
```

模型默认 `BAAI/bge-reranker-v2-m3`，复用 `EMBEDDING_BASE_URL` / `EMBEDDING_API_KEY`（同一个硅基流动账号），不需要额外密钥。

`RERANK_MIN_SCORE` 的标定方式与相似度下限相同，先用 `RERANK_SHADOW=true` 收集分布（照常调用并记录 `rerankScores`，但结果仍用向量排序），再定阈值。**注意 rerank 分数与向量相似度不是一个尺度**：当前实测 bge-reranker-v2-m3 通过硅基流动返回的是归一化到 0~1 的分数，相关约 0.26~0.99，无关约 0.001~0.007。

一次实测（4 份文档 / 34 分块 / 10 条评估题，`npm run eval`）：

| | 精排关 | 精排开 + 阈值 0.1 |
| --- | --- | --- |
| 有答案的题 recall@5 | 8/8 | 8/8 |
| 库里没有的题正确拒答 | **0/2** | **2/2** |
| 每题进入提示词的分块数 | 5 | 1~4 |
| 单次检索耗时 | ~290ms | ~900ms |

代价是首字延迟增加数百毫秒。文档多、检索预算大时收益更明显；如果只有几十个分块，`RETRIEVAL_MIN_SCORE` 调高往往就够，可以先不开精排。

#### 在更大的语料上重新标定（23 条评估集）

上面的结论来自 4 份文档的小语料。换成语料更完整的演示知识库（README / DESIGN / TODO，28 个分块）重跑后，结论变了：

| 配置 | recall@5 | recall@20 | MRR@5 | 正确拒答 | 单次耗时 |
| --- | --- | --- | --- | --- | --- |
| 基线（向量下限 0.35） | 83.3% | 100% | 0.625 | 0/5 | 245ms |
| **精排只重排，不设阈值** | **100%** | 100% | **0.768** | 0/5 | 650ms |
| 精排 + 阈值 0.1 | 61.1% | 61.1% | 0.583 | 4/5 | 709ms |
| 向量下限提到 0.5 | 72.2% | 77.8% | 0.579 | 4/5 | 206ms |

三个可直接抄走的结论：

1. **精排最大的价值是排序，不是过滤。** 基线里 recall@20 已经是 100%，但 top-5 只有 83.3%——有三条相关分块被排在 8、13、19 名。精排只重排、不设阈值，就能把这部分全部救回来（83.3% → 100%，MRR 0.625 → 0.768）。
2. **任何为了拒答而上调阈值的手段都在牺牲召回。** 精排阈值 0.1 能把无关问题的正确拒答从 0/5 提到 4/5，但 top-5 命中率掉到 61.1%；把向量下限提到 0.5 也是同样的取舍（拒答 4/5，命中 72.2%）。
3. **阈值分数在不同语料上不可复用。** 同一套代码，旧语料上 `RERANK_MIN_SCORE=0.1` 表现良好，换到新语料就把一半正样本滤掉了（实测负样本最高 0.135、正样本最低 0.132，分数区间重叠，单一阈值分不开）。

因此生产默认**只把精排当排序器用**（`RERANK_ENABLED=true`，不设 `RERANK_MIN_SCORE`）：它永远只改善顺序、不会丢资料。拒答交给提示词（资料无关时模型可以不引用）和严格模式；确实需要阈值时，必须用你自己的语料重新标定。

#### 混合检索（默认关闭）

向量检索擅长语义，但对「型号 / 人名 / 错误码 / 代码标识符」这类字面内容不敏感。开启后会在向量召回之外再跑一路 MySQL 全文检索（ngram 分词，中文按二元组切，不需要额外词典），用 RRF 融合两路名次：

```ini
RETRIEVAL_HYBRID=true
```

**实测结论：开启与关闭的指标持平，所以默认关闭。** 80 条题里 `literal` 已经被向量 + 精排打到 100%，关键词路要等语料变大、标识符更多时才显出价值；关键词路失败会自动退回纯向量结果，不影响主流程。

#### 字面查询路由（默认开启）

字面型问题（型号、错误码、版本号、路径、camelCase 标识符、引号短语）才是关键词路真正能补的地方，所以路由是自动的，且**不受 `RETRIEVAL_HYBRID` 开关影响**（`server/src/modules/rag/route.ts`）：

| 查询 | 判定 | 走哪一路 |
| --- | --- | --- |
| `RETRIEVAL_MIN_SCORE 是做什么的？` | 含 `_` 与全大写标识符 | `both`（`literal-query`） |
| `ERR-4012 怎么解决` | 错误码 | `both` |
| `bge-m3 的维度是多少` | 型号 | `both` |
| `怎么部署这个项目` | 普通自然语句 | 跟随 `RETRIEVAL_HYBRID`（默认 `dense`） |

判定刻意保守：普通中英文句子一条正则都不命中，否则每条问题都要多打一次 MySQL 全文检索、却换不回精度。构造布尔查询时，标识符和引号短语一律包成 `+"..."` 短语——裸写 `bge-m3` 在 BOOLEAN MODE 里会被解析成「必须含 `bge` **且排除** `m3`」，正好把要查的词排掉。

`retrieval_meta.retrieval` 里会记下 `route` 和 `routeReason`，回放坏例时先看这两个字段，能区分「路由判错」和「排序不行」。

#### 结果去重 + MMR（默认关闭）

`server/src/modules/rag/retrieve.ts` 里还有一层可选的结果筛选：按字符三元组 Jaccard 去掉高度重叠的分块（同一段的相邻子块），再用 MMR 在「相关性」和「多样性」之间折中，避免父子块把 topK 占满。

**实测在这套语料上是负收益，所以默认关闭**：80 条题 recall@5 从 98.6% 掉到 94.3%（`RETRIEVAL_MMR_LAMBDA=0.9` 时也只到 95.7%），掉得最多的是 `literal` 和 `followup`。原因是同一段的相邻子块重叠度本来就高，被当成重复删掉的那条往往才是含答案的特征串。换自己的语料、确认重叠块真的在浪费 token 时再开：

```ini
RETRIEVAL_MMR=true
RETRIEVAL_MMR_LAMBDA=0.7   # 越大越看重相关性
```

评估工具：`cd server && npm run eval`，读取 `server/eval/dataset.json`，输出 recall@k / MRR / 拒答率，报告写到 `server/eval/reports/`（已在 `.gitignore` 中）。

#### 评估集 v3（80 条，分题型）

`server/eval/dataset.json` 已扩到 80 条，按 6 类分层：`semantic` 25、`literal` 15、`table` 12、`multi-hop` 10、`followup` 8、`negative` 10。每条都带 `goldenAnswer`（留给生成层评估），检索判定仍用正文特征串。

```bash
cd server
npm run eval:validate              # 不调用模型，校验 ID、followup 指向、contains 是否真在分块里
npm run eval                       # 完整 80 条
npm run eval -- --type=literal     # 只跑某一类，调参时用
npm run eval -- --write-baseline   # 更新 server/eval/baseline.json
npm run eval -- --check            # 比基线下降超过阈值时退出码非 0
```

当前基线（`server/eval/baseline.json`，bge-m3 + 向量下限 0.35，精排关）：

| 题型 | 条数 | recall@5 | recall@20 | MRR@5 |
| --- | --- | --- | --- | --- |
| semantic | 25 | 80.0% | 100% | 0.653 |
| literal | 15 | 100% | 100% | 0.761 |
| table | 12 | 91.7% | 100% | 0.750 |
| multi-hop | 10 | 90.0% | 100% | 0.645 |
| followup | 8 | 87.5% | 100% | 0.619 |
| 有答案合计 | 70 | **88.6%** | 100% | 0.688 |
| 不可答 | 10 | 正确拒答 1/10 | - | - |

同一套题开启精排、不设阈值、字面路由自动生效、MMR 关闭（即当前默认配置）：

| 题型 | 条数 | recall@5 | MRR@5 | 多证据全中 |
| --- | --- | --- | --- | --- |
| semantic | 25 | 100% | 0.868 | 25/25 |
| literal | 15 | 100% | 0.611 | 15/15 |
| table | 12 | 100% | 0.917 | 12/12 |
| multi-hop | 10 | 90.0% | 0.642 | 8/10 |
| followup | 8 | 100% | 0.729 | 8/8 |
| 有答案合计 | 70 | **98.6%** | **0.773** | 68/70 |
| 不可答 | 10 | 正确拒答 0/10 | - | - |

五个可直接抄走的结论：

1. **精排值得开**：recall@5 88.6% → 98.6%，MRR 0.688 → 0.773；代价是平均检索耗时 254ms → 约 0.9~1.9s（同一套代码两次实测差一倍，主要是精排服务耗时波动：单次 0.4~0.9s）。
2. **不设阈值时不可答题拒答率是 0/10**。拒答交给严格模式和 UI 标注，不要为了拒答把阈值设死、牺牲召回。
3. **followup 从 6/8 补到 8/8**，靠两件事：序数追问拼上一轮回答正文，以及精排用改写后的检索串而不是用户原话（[chat/routes.ts](server/src/modules/chat/routes.ts)）。
4. **literal 已不需要额外的关键词路**：bge-m3 + 精排在 28 分块的小语料上就是 100%。字面路由留着是因为它便宜、且在精排服务挂掉时还能兜住型号类查询；收益要等语料变大再验证。
5. **`multi-hop` 的 8/10 是当前上限**（两条题的证据分块相隔较远，单一查询召不全）。注意：语料重新切片（结构感知切片 + 父子块）会让这套数字整体漂移，历史表格不能跨版本对比，改完切片要重跑 `npm run eval -- --write-baseline`。


### 长对话摘要

发给模型的历史只保留最近 10 条消息。更早的内容会被压缩成一段摘要（`conversations.summary`），随提示词一起传下去，所以长对话不会在第 6 轮之后「忘记」前面说过什么。

- **怎么触发**：每次回答结束后（不阻塞响应）检查一次——滑出窗口的消息、且还没被摘要覆盖的，累积到 6 条以上就重新合并摘要。摘要会写回对话，并记录覆盖到哪条消息（`summary_until_message_id`），下次只处理新增部分。
- **成本**：平均每 3 轮对话多一次模型调用，计入 `usage_logs` 的 `summary` 类型。
- **失败处理**：摘要生成失败只记日志，保留旧摘要，不影响问答。
- **重新生成/编辑消息**会让旧摘要作废（因为它可能引用了已被删除的内容），下次重新累积。
- 相关参数在 `server/src/config.ts` 的 `chat` 段：`maxHistoryMessages`、`summaryMinMessages`、`summaryMaxChars`、`summaryInputChars`。

### 流式阶段提示

`/api/chat` 的 SSE 除了消息事件，还会发 `stage`：

- `retrieving`：开始检索；
- `reranking`：即将调用精排（仅在开启精排且候选多于一条时）；
- `generating`：检索完成，带 `hits`（进入提示词的资料条数）。

前端在对话工具栏显示「正在检索资料… / 正在精排候选片段… / 已找到 N 个片段，正在生成回答…」，回答结束、报错或用户停止时自动清除。连接每 15 秒发一行 `: ping` 注释心跳，前端的 SSE 解析器会忽略注释。

### 行内引用

回答正文里的 `[1]`、`[2][3]`、`[4, 5]` 会渲染成可点击角标，点击直接打开阅读抽屉并定位到对应分块。生成过程中来源还没到达时显示中性角标；回答结束后仍对不上的编号标红，并在来源下方汇总「有 N 处引用无法对应资料」。问答日志新增 `invalidCitations`，用来观察模型编造编号的情况。

### 检索诊断

每条回答落库时会把 `retrieval_meta` 一起存下来（迁移 020）：

- 实际检索串、是否做过追问改写、无效引用数；
- 命中分块：分块 id、文档、页码、向量分、精排分、来自哪一路（dense / keyword / both）；
- 候选数、被下限过滤数、关键词命中数、精排是否降级；
- 检索 / 首字 / 总耗时；
- 当时生效的配置快照：`topK`、严格模式、回复风格、`minScore`、hybrid 与 rerank 开关、rerank 模型、embedding 与对话模型、`chunkerVersion`、`promptVersion`。

回答下方可以展开「检索诊断」查看 JSON，历史回答也有。改切片或提示词时同步改 `CHUNKER_VERSION`（`server/src/modules/worker/chunk.ts`）和 `PROMPT_VERSION`（`server/src/modules/chat/prompt.ts`），诊断里就能区分新旧回答。

### 回答反馈

每条回答下方有 👍 / 👎。点踩会先记一条负反馈，再弹出原因（答非所问 / 资料过时 / 找不到信息 / 引用错误 / 内容不完整 / 其他），可以补一句不超过 500 字的说明；同一条消息重复提交会覆盖上一次，不会产生多条记录。

- 数据表：`message_feedback`（迁移 019），一条消息每个用户只保留一条；
- 接口：`POST /api/messages/:id/feedback`，只能给自己的助手消息反馈，限流 30 次/分钟；
- 历史回答也能反馈：打开对话时消息会带上数据库 id，点踩时用它关联。

## 部署

推荐结构：nginx 托管前端构建产物并反代 `/api`；后端和 Qdrant 只监听 127.0.0.1；MySQL 不对外。`deploy/` 下有可直接修改使用的模板：

| 文件 | 用途 |
| --- | --- |
| `personal-knowledge.service` | 后端的 systemd 服务（`npm run start`） |
| `qdrant.service` | Qdrant 官方 Linux 二进制的 systemd 服务，只绑定 127.0.0.1 |
| `nginx-knowledge.conf` | 80 跳转 443，静态文件 + `/api` 反代（SSE 不缓冲、传 `Host`）、安全响应头 |
| `backup.sh` | 每日备份 MySQL 和上传文件，保留最近 14 份 |

要点：

- 反代必须原样传递 `Host`（后端按它做同源校验），并设置 `X-Forwarded-Proto`（后端已 `trust proxy` 回环地址，Cookie 才会带 `Secure`）。必须用 HTTPS。
- 前端是单页应用：`/chat`、`/notes` 这类页面地址由前端路由处理，静态服务器必须把未命中的路径回退到 `index.html`（模板里是 `try_files $uri /index.html`），否则刷新或直接访问这些地址会 404。
- 前端：本机 `pnpm build`，把 `dist/` 上传到服务器；后端：上传 `server/`（不含 `node_modules`、`.env`、`uploads`），`npm ci` 后 `systemctl restart personal-knowledge`；有新迁移时先 `npm run migrate`。
- 不要把 Qdrant（6333/6334）和 MySQL（3306）绑定到公网。若用 Docker 运行 Qdrant，端口映射写成 `127.0.0.1:6333:6333`。
- 内存紧张的小机器建议加 swap；两个 systemd 服务都设了 `MemoryMax`。
- 日志为 JSON 行：`journalctl -u personal-knowledge -o cat | grep '"event":"request"'`；问答另有 `"event":"chat"`（含检索命中、耗时、token，不含问题与回答内容）。

### 日常更新（一键部署）

服务器上的 `/opt/personal-knowledge` 是 git 仓库，本地用脚本完成「构建 → 上传 → 拉取 → 迁移 → 重启」：

```powershell
./scripts/deploy.ps1                  # 完整部署（前端 + 后端）
./scripts/deploy.ps1 -SkipFrontend    # 只更新后端（前端没改动时）
./scripts/deploy.ps1 -SkipBuild       # 复用上次 dist，不重新构建
```

脚本要求本机能 SSH 到服务器（默认用 `~/.ssh/id_ed25519_pk`，没有则回退到密码）。**注意：某些代理客户端会拦截 22 端口，需要给服务器 IP 加直连规则。**

服务端步骤在 `scripts/deploy-remote.sh`，单独执行也可以：

```bash
cd /opt/personal-knowledge && SKIP_FRONTEND=1 bash /tmp/deploy-remote.sh
```

脚本只在 `package-lock.json` 变化时才 `npm ci`；迁移用 `npm run migrate`（幂等，已应用的会跳过）。前端旧的构建产物会保留在 `dist.prev`，出问题可以立刻切回。

### 备份与恢复

- 备份：`crontab -e` 加 `30 3 * * * /opt/personal-knowledge/deploy/backup.sh >> /var/log/pk-backup.log 2>&1`。产物在 `/var/backups/personal-knowledge/`（`db-*.sql.gz`、`uploads-*.tgz`）。建议再定期拷贝一份到别的机器。
- 恢复：`gunzip -c db-xxx.sql.gz | mysql -u... 库名`；`tar xzf uploads-xxx.tgz -C server/`；然后运行 `npm run reindex` 重建向量。
- 向量不进备份：它可以由数据库里的分块完整重建。
- 用户侧的「导出个人数据」（个人中心 → 系统设置）是另一个功能：只导出该账号的 JSON，不含原始文件。它现在先流式写到 `server/tmp/` 再整份发送，内存占用与账号数据量无关，不会因为数据多把后端打挂。

## 文档

- [DESIGN.md](./DESIGN.md)：视觉与页面结构设计规范
- [TODO.md](./TODO.md)：分阶段实施计划
