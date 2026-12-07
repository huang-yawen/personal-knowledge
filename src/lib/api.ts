export type KnowledgeBaseDto = {
  id: number;
  name: string;
  description: string;
  // 给 AI 的回答指令，会拼进提示词
  instructions: string;
  documentCount: number;
  createdAt: string;
  updatedAt: string;
};

export type DocumentStatusDto = "pending" | "parsing" | "embedding" | "done" | "failed";

// 资料类型是比标签更粗的一层分类，取值固定，后端同一份列表做校验
export const DOCUMENT_TYPES = ["报告", "论文", "合同", "规范", "手册", "其他"] as const;

// 解析质量快照：level 为 ok 时不提示，warn / bad 在文档列表里标出来
export type ParseQualityDto = {
  level: "ok" | "warn" | "bad";
  score: number;
  chars: number;
  pageCount: number | null;
  charsPerPage: number | null;
  tableRows: number;
  headings: number;
  ocrUsed: boolean;
  issues: string[];
};

export type DocumentDto = {
  id: number;
  knowledgeBaseId: number;
  name: string;
  mimeType: string;
  sizeBytes: number;
  status: DocumentStatusDto;
  errorMessage: string | null;
  // 由笔记生成的文档，值为来源笔记 id
  sourceNoteId: number | null;
  // 处理完成后由 AI 生成，可能为空（笔记生成的文档、额度用完或生成失败时没有）
  summary: string | null;
  suggestedQuestions: string[] | null;
  // 解析质量：旧文档（迁移前解析）为 null
  parseQuality: ParseQualityDto | null;
  needsReview: boolean;
  // 元数据：没设置过时 tags 为 null，展示时统一当空数组
  tags: string[] | null;
  docType: string | null;
  // YYYY-MM-DD，没设置时为 null
  effectiveAt: string | null;
  createdAt: string;
  updatedAt: string;
};

// 文档信息修改：只传要改的字段，传 null / 空串表示清空
export type DocumentPatch = {
  name?: string;
  tags?: string[];
  docType?: string | null;
  effectiveAt?: string | null;
};

// 登录状态失效（会话过期、被踢下线）时的统一处理，由登录状态模块注册
let onUnauthorized: (() => void) | undefined;
export const setUnauthorizedHandler = (handler: () => void) => {
  onUnauthorized = handler;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api${path}`, {
    // 上传文件时由浏览器自动带上 multipart 边界，不能手动指定 Content-Type
    headers: init?.body instanceof FormData ? undefined : { "Content-Type": "application/json" },
    ...init,
  });
  // 账户接口自己处理 401（如登录密码错误），其余接口遇到 401 说明登录已失效
  if (response.status === 401 && !path.startsWith("/auth/")) onUnauthorized?.();
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `请求失败（${response.status}）`);
  }
  return (response.status === 204 ? undefined : response.json()) as Promise<T>;
}

export const listKnowledgeBases = () => request<KnowledgeBaseDto[]>("/knowledge-bases");

export const createKnowledgeBase = (input: { name: string; description?: string; instructions?: string }) =>
  request<KnowledgeBaseDto>("/knowledge-bases", { method: "POST", body: JSON.stringify(input) });

export const listDocuments = (knowledgeBaseId: number) =>
  request<DocumentDto[]>(`/knowledge-bases/${knowledgeBaseId}/documents`);

export const uploadDocument = (knowledgeBaseId: number, file: File) => {
  const body = new FormData();
  body.append("file", file);
  return request<DocumentDto>(`/knowledge-bases/${knowledgeBaseId}/documents`, { method: "POST", body });
};

export const deleteDocument = (id: number) => request<void>(`/documents/${id}`, { method: "DELETE" });

// 当前用户用过的标签及数量，对话页的筛选面板用它列可选项
export type DocumentTagDto = { tag: string; count: number };

export const listDocumentTags = () => request<DocumentTagDto[]>("/documents/tags");

export type ChatSource = {
  index: number;
  chunkId: number;
  documentId: number;
  documentName: string;
  page: number | null;
  content: string;
  score: number;
};

export type ChatStageName = "retrieving" | "reranking" | "generating";

export type ChatEvent =
  | { type: "conversation"; id: number }
  // 后端处理到哪一步：检索 → 精排 → 生成，用于前端显示当前状态
  | { type: "stage"; stage: ChatStageName; hits?: number }
  | { type: "sources"; sources: ChatSource[] }
  | { type: "delta"; text: string }
  | { type: "followups"; items: string[] }
  // 回答已落库，带回消息 id；之后点踩要用它关联反馈
  | { type: "saved"; messageId: number; retrievalMeta?: RetrievalMeta }
  | { type: "done" }
  | { type: "error"; message: string };

// 检索范围筛选：标签、类型都是「任一命中」，日期是生效日期的闭区间。
// 与知识库范围是两回事：知识库是「在哪些资料里找」，筛选是「只看其中符合这些条件的」
export type ChatFilters = {
  tags: string[];
  docTypes: string[];
  // YYYY-MM-DD，空串表示不限
  from: string;
  to: string;
};

export const emptyChatFilters = (): ChatFilters => ({ tags: [], docTypes: [], from: "", to: "" });

// 筛选按钮上的数字：标签、类型、时间范围各算一项
export const countChatFilters = (filters: ChatFilters) =>
  [filters.tags.length, filters.docTypes.length, filters.from || filters.to].filter(Boolean).length;

// 全空时不发给后端：不传 filters 和传空条件等价，但让请求报文保持干净
const compactFilters = (filters: ChatFilters) => {
  const body: Record<string, unknown> = {};
  if (filters.tags.length > 0) body.tags = filters.tags;
  if (filters.docTypes.length > 0) body.docTypes = filters.docTypes;
  if (filters.from) body.from = filters.from;
  if (filters.to) body.to = filters.to;
  return Object.keys(body).length > 0 ? body : undefined;
};

// 读取问答接口的 SSE 流，逐个产出事件
export async function* streamChat(
  messages: { role: "user" | "assistant"; content: string }[],
  knowledgeBaseIds: number[],
  conversationId: number | null,
  filters: ChatFilters,
  signal: AbortSignal,
): AsyncGenerator<ChatEvent> {
  const compact = compactFilters(filters);
  const response = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages, knowledgeBaseIds, conversationId, ...(compact ? { filters: compact } : {}) }),
    signal,
  });
  if (response.status === 401) onUnauthorized?.();
  if (!response.ok || !response.body) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `请求失败（${response.status}）`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // 事件之间以空行分隔
    for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (block.startsWith("data:")) yield JSON.parse(block.slice(5).trim()) as ChatEvent;
    }
  }
}

export type MessageFeedbackRating = "positive" | "negative";

// 一条回答的检索诊断：分块、分数、耗时和当时的配置，用于回放坏例
export type RetrievalMeta = {
  retrievalQuery: string;
  rewritten: boolean;
  // 本次生效的范围筛选；null 表示没开筛选
  filters?: ChatFilters | null;
  invalidCitations: number;
  // 通用知识段落里混进来的编号数：这些编号不会生成来源，只用于诊断
  generalKnowledgeCitations?: number;
  stages: {
    retrievalMs: number | null;
    firstTokenMs: number | null;
    followupMs: number | null;
    totalMs: number;
  };
  retrieval: {
    candidates: number;
    filtered: number;
    keywordHits: number;
    // 本次实际走的检索路：dense 只跑向量，keyword 只跑关键词，both 两路融合
    route?: "dense" | "keyword" | "both";
    // 走这一路的原因（literal-query / global-config / forced-*），用于回放坏例时判断路由是否合理
    routeReason?: string;
    scores: number[];
    topScore: number | null;
    rerank: { applied: boolean; degraded: boolean; ms: number | null; scores: number[] | null };
  };
  chunks: {
    chunkId: number;
    documentId: number;
    documentName: string;
    page: number | null;
    score: number;
    rerankScore: number | null;
    matchedBy: "dense" | "keyword" | "both";
    headingPath?: string | null;
    kind?: "text" | "table" | "code";
    contextChars?: number;
  }[];
  config: Record<string, unknown>;
};
export type MessageFeedbackReason =
  | "off_topic"
  | "outdated"
  | "not_found"
  | "wrong_citation"
  | "incomplete"
  | "other";

export type MessageFeedbackInput = {
  rating: MessageFeedbackRating;
  reason?: MessageFeedbackReason;
  comment?: string;
};

// 给某条回答点赞/点踩；同一条消息重复提交会覆盖上一次（例如点踩后补充原因）
export const submitMessageFeedback = (messageId: number, input: MessageFeedbackInput) =>
  request<void>(`/messages/${messageId}/feedback`, { method: "POST", body: JSON.stringify(input) });

export type ConversationDto = {  id: number;
  title: string;
  // 检索范围，空数组表示全部知识库
  knowledgeBaseIds: number[];
  isFavorite: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
};

export type ConversationDetailDto = ConversationDto & {
  messages: {
    id: number;
    role: "user" | "assistant";
    content: string;
    citations: ChatSource[] | null;
    // 用户中途停止生成，这条回答不完整
    incomplete: boolean;
    // 本条回答的检索诊断；老消息没有
    retrievalMeta: RetrievalMeta | null;
  }[];
};

export const listConversations = (query = "", archived = false) =>
  request<ConversationDto[]>(`/conversations?${new URLSearchParams({ ...(query ? { q: query } : {}), ...(archived ? { archived: "1" } : {}) })}`);

export const updateConversation = (id: number, patch: { title?: string; isFavorite?: boolean; archived?: boolean }) =>
  request<ConversationDto>(`/conversations/${id}`, { method: "PATCH", body: JSON.stringify(patch) });

export const getConversation = (id: number) => request<ConversationDetailDto>(`/conversations/${id}`);

export const summarizeConversation = (id: number) =>
  request<{ summary: string }>(`/conversations/${id}/summary`, { method: "POST" });

export const deleteConversation = (id: number) => request<void>(`/conversations/${id}`, { method: "DELETE" });

export type DocumentChunkDto = { id: number; chunkIndex: number; content: string; page: number | null };

export const getDocumentChunks = (id: number) =>
  request<{ document: DocumentDto; chunks: DocumentChunkDto[] }>(`/documents/${id}/chunks`);

export type ActivityType = "kb_created" | "doc_uploaded" | "doc_ready" | "doc_failed" | "conversation_started" | "note_created";

export type ActivityDto = { id: number; type: ActivityType; title: string; refId: number | null; createdAt: string };

export type OverviewDto = {
  knowledgeBases: number;
  documents: number;
  conversations: number;
  // 需要处理：失败或仍在处理中的文档
  attention: { id: number; name: string; knowledgeBaseId: number; status: DocumentStatusDto; errorMessage: string | null }[];
};

export const getOverview = () => request<OverviewDto>("/overview");

export const listActivities = (before?: number) =>
  request<ActivityDto[]>(`/activities?limit=30${before ? `&before=${before}` : ""}`);

// mode=ocr：跳过文字层，把 PDF / 图片按扫描件重新识别（用于「解析质量差」的文档）
export const retryDocument = (id: number, mode?: "ocr") =>
  request<DocumentDto>(`/documents/${id}/retry`, {
    method: "POST",
    body: mode ? JSON.stringify({ mode }) : undefined,
  });

// 改名称 / 标签 / 类型 / 生效日期：只传要改的字段
export const updateDocument = (id: number, patch: DocumentPatch) =>
  request<DocumentDto>(`/documents/${id}`, { method: "PATCH", body: JSON.stringify(patch) });

export type NoteListItemDto = {
  id: number;
  title: string;
  preview: string;
  category: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
};

export type NoteSourceInput = { type: "document" | "conversation"; refId: number; chunkId?: number; label: string };

// available 为 false 表示来源资源已被删除，只保留名称
export type NoteSourceDto = Omit<NoteSourceInput, "chunkId"> & { id: number; chunkId: number | null; available: boolean };

// 笔记所在的知识库及处理状态；outdated 表示笔记在同步之后又被修改过
export type NoteKnowledgeBaseDto = {
  documentId: number;
  knowledgeBaseId: number;
  knowledgeBaseName: string;
  status: DocumentStatusDto;
  errorMessage: string | null;
  outdated: boolean;
};

export type NoteDto = Omit<NoteListItemDto, "preview"> & {
  content: string;
  sources: NoteSourceDto[];
  knowledgeBase: NoteKnowledgeBaseDto | null;
};

export const listNotes = (query = "", tag = "") =>
  request<NoteListItemDto[]>(`/notes?${new URLSearchParams({ ...(query ? { q: query } : {}), ...(tag ? { tag } : {}) })}`);

export const listNotesBySource = (type: "document" | "conversation", refId: number) =>
  request<NoteListItemDto[]>(`/notes?${new URLSearchParams({ sourceType: type, refId: String(refId) })}`);

export const listNoteTags = () => request<{ tag: string; count: number }[]>("/notes/tags");

export const getNote = (id: number) => request<NoteDto>(`/notes/${id}`);

export const createNote = (input: { title?: string; content?: string; sources?: NoteSourceInput[] } = {}) =>
  request<NoteDto>("/notes", { method: "POST", body: JSON.stringify(input) });

export type NotePatch = { title?: string; content?: string; category?: string; tags?: string[] };

export const updateNote = (id: number, patch: NotePatch) =>
  request<NoteDto>(`/notes/${id}`, { method: "PATCH", body: JSON.stringify(patch) });

export const deleteNote = (id: number) => request<void>(`/notes/${id}`, { method: "DELETE" });

export type NoteAiAction = "summary" | "outline" | "keywords" | "explain" | "rewrite" | "polish";

// 只返回候选内容，不会修改笔记
export const runNoteAi = (action: NoteAiAction, text: string) =>
  request<{ result: string }>("/notes/ai", { method: "POST", body: JSON.stringify({ action, text }) });

// AI 生成笔记草稿：基于知识库检索资料，不会写库；确认后再用 createNote 保存
export const generateNote = (topic: string, knowledgeBaseIds: number[] = []) =>
  request<{ title: string; content: string; sources: NoteSourceInput[] }>("/notes/generate", {
    method: "POST",
    body: JSON.stringify({ topic, knowledgeBaseIds }),
  });

// 加入知识库；已在同一知识库则重新同步，在别的知识库则切换
export const addNoteToKnowledgeBase = (id: number, knowledgeBaseId: number) =>
  request<NoteDto>(`/notes/${id}/knowledge-base`, { method: "PUT", body: JSON.stringify({ knowledgeBaseId }) });

export const removeNoteFromKnowledgeBase = (id: number) => request<NoteDto>(`/notes/${id}/knowledge-base`, { method: "DELETE" });

export type UserDto = { id: number; username: string; displayName: string; isAdmin: boolean };

export const getMe = () => request<UserDto>("/auth/me");

export const login = (username: string, password: string) =>
  request<UserDto>("/auth/login", { method: "POST", body: JSON.stringify({ username, password }) });

export const register = (input: { username: string; password: string; displayName?: string; inviteCode: string }) =>
  request<UserDto>("/auth/register", { method: "POST", body: JSON.stringify(input) });

export const logout = () => request<void>("/auth/logout", { method: "POST" });

export const updateDisplayName = (displayName: string) =>
  request<UserDto>("/auth/me", { method: "PATCH", body: JSON.stringify({ displayName }) });

export const changePassword = (oldPassword: string, newPassword: string) =>
  request<void>("/auth/password", { method: "POST", body: JSON.stringify({ oldPassword, newPassword }) });

export type ReplyStyle = "concise" | "balanced" | "detailed";

export type SettingsDto = {
  replyStyle: ReplyStyle;
  // 每次回答引用的资料条数
  topK: number;
  // 新对话默认的知识库范围，空数组表示全部
  defaultKnowledgeBaseIds: number[];
  // 严格模式：只依据知识库资料回答
  strictMode: boolean;
};

export const getSettings = () => request<SettingsDto>("/settings");

export const saveSettings = (settings: SettingsDto) =>
  request<SettingsDto>("/settings", { method: "PUT", body: JSON.stringify(settings) });

export type StatsDto = {
  conversations: number;
  conversationsMonth: number;
  knowledgeBases: number;
  documents: number;
  documentsDone: number;
  documentsFailed: number;
  chunks: number;
  notes: number;
  notesMonth: number;
  tokens: { today: number; month: number; total: number; dailyLimit: number };
};

export const getStats = () => request<StatsDto>("/stats");

// 导出个人数据：返回 JSON 文件内容，由调用方触发下载
export const exportData = async () => {
  const response = await fetch("/api/account/export");
  if (response.status === 401) onUnauthorized?.();
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `请求失败（${response.status}）`);
  }
  return response.blob();
};

export const deleteAccount = (password: string) =>
  request<void>("/account", { method: "DELETE", body: JSON.stringify({ password }) });

export const updateKnowledgeBase = (id: number, input: { name: string; description: string; instructions: string }) =>
  request<KnowledgeBaseDto>(`/knowledge-bases/${id}`, { method: "PATCH", body: JSON.stringify(input) });

// 管理员接口
export type AdminInviteDto = { code: string; createdAt: string; usedAt: string | null; usedBy: string | null };

export type AdminUserDto = {
  id: number;
  username: string;
  displayName: string;
  isAdmin: boolean;
  createdAt: string;
  documents: number;
  notes: number;
  conversations: number;
  tokensToday: number;
  tokensTotal: number;
};

export const listInvites = () => request<AdminInviteDto[]>("/admin/invites");

export const createInvite = () => request<{ code: string }>("/admin/invites", { method: "POST" });

export const deleteInvite = (code: string) => request<void>(`/admin/invites/${encodeURIComponent(code)}`, { method: "DELETE" });

export const listAdminUsers = () => request<AdminUserDto[]>("/admin/users");

export const resetUserPassword = (id: number, newPassword: string) =>
  request<void>(`/admin/users/${id}/password`, { method: "POST", body: JSON.stringify({ newPassword }) });
