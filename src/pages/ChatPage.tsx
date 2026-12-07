import { useEffect, useState } from "react";
import { ChevronDown, LibraryBig, SlidersHorizontal, Sparkles, ShieldCheck } from "lucide-react";
import { useAui } from "@assistant-ui/react";
import { Thread } from "@/components/assistant-ui/elements/thread.aui";
import { FeedbackDialog } from "@/components/FeedbackDialog";
import { FeedbackNotice } from "@/components/FeedbackNotice";
import {
  DOCUMENT_TYPES,
  countChatFilters,
  emptyChatFilters,
  getSettings,
  listDocumentTags,
  listKnowledgeBases,
  saveSettings,
  type DocumentTagDto,
  type KnowledgeBaseDto,
  type SettingsDto,
} from "@/lib/api";
import { useChatStore } from "@/lib/chat-store";
import { MyRuntimeProvider } from "@/MyRuntimeProvider";
import { useEscapeKey } from "@/hooks/use-escape-key";

export function ChatPage() {
  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBaseDto[]>([]);
  const [tagOptions, setTagOptions] = useState<DocumentTagDto[]>([]);
  const [settings, setSettings] = useState<SettingsDto | null>(null);
  const [isScopeOpen, setIsScopeOpen] = useState(false);
  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const { knowledgeBaseIds, setKnowledgeBaseIds, filters, setFilters, threadKey, initialMessages } = useChatStore();

  useEffect(() => {
    Promise.all([
      listKnowledgeBases().then(setKnowledgeBases).catch(console.error),
      getSettings().then(setSettings).catch(console.error),
      listDocumentTags().then(setTagOptions).catch(console.error),
    ]);
  }, []);

  // 范围按钮上的文字：全部 / 单个知识库名 / N 个知识库
  const scopeLabel =
    knowledgeBaseIds.length === 0
      ? "全部知识库"
      : knowledgeBaseIds.length === 1
        ? (knowledgeBases.find((base) => base.id === knowledgeBaseIds[0])?.name ?? "1 个知识库")
        : `${knowledgeBaseIds.length} 个知识库`;
  const filterCount = countChatFilters(filters);

  useEscapeKey(isScopeOpen, () => setIsScopeOpen(false));
  useEscapeKey(isFilterOpen, () => setIsFilterOpen(false));

  const toggleBase = (id: number) =>
    setKnowledgeBaseIds(knowledgeBaseIds.includes(id) ? knowledgeBaseIds.filter((item) => item !== id) : [...knowledgeBaseIds, id]);

  // 标签和类型都是多选「或」：选了「财报」和「合同」，两类的资料都会进检索范围
  const toggleTag = (tag: string) =>
    setFilters({
      ...filters,
      tags: filters.tags.includes(tag) ? filters.tags.filter((item) => item !== tag) : [...filters.tags, tag],
    });

  const toggleDocType = (type: string) =>
    setFilters({
      ...filters,
      docTypes: filters.docTypes.includes(type)
        ? filters.docTypes.filter((item) => item !== type)
        : [...filters.docTypes, type],
    });

  const toggleStrictMode = async () => {
    if (!settings) return;
    const next = !settings.strictMode;
    setSettings((prev) => (prev ? { ...prev, strictMode: next } : null));
    await saveSettings({ ...settings, strictMode: next }).catch(console.error);
  };

  return (
    <div className="chat-page">
      <div className="chat-toolbar">
        <div className="scope-picker">
          <button className="library-selector" type="button" aria-haspopup="true" aria-expanded={isScopeOpen} onClick={() => { setIsScopeOpen((open) => !open); setIsFilterOpen(false); }}>
            <LibraryBig size={16} />
            <span>{scopeLabel}</span>
            <ChevronDown size={15} />
          </button>
          {isScopeOpen && (
            <>
              <button className="scope-backdrop" type="button" aria-label="关闭知识库范围" onClick={() => setIsScopeOpen(false)} />
              <div className="scope-menu" role="group" aria-label="知识库范围">
                <label>
                  <input type="checkbox" checked={knowledgeBaseIds.length === 0} onChange={() => setKnowledgeBaseIds([])} />
                  <span>全部知识库</span>
                </label>
                {knowledgeBases.map((base) => (
                  <label key={base.id}>
                    <input type="checkbox" checked={knowledgeBaseIds.includes(base.id)} onChange={() => toggleBase(base.id)} />
                    <span>{base.name}</span>
                  </label>
                ))}
              </div>
            </>
          )}
        </div>
        {/* 元数据筛选：在知识库之上再限定「只看打了这些标签 / 这段日期」的资料 */}
        <div className="filter-picker">
          <button
            type="button"
            className={`filter-toggle ${filterCount > 0 ? "active" : ""}`}
            aria-haspopup="true"
            aria-expanded={isFilterOpen}
            aria-label={`按标签、类型或日期筛选检索范围${filterCount > 0 ? `（已选 ${filterCount} 项）` : ""}`}
            onClick={() => { setIsFilterOpen((open) => !open); setIsScopeOpen(false); }}
            title="按标签、类型或生效日期限定检索范围"
          >
            <SlidersHorizontal size={14} />
            <span>筛选{filterCount > 0 ? ` · ${filterCount}` : ""}</span>
          </button>
          {isFilterOpen && (
            <>
              <button className="scope-backdrop" type="button" aria-label="关闭筛选" onClick={() => setIsFilterOpen(false)} />
              <div className="filter-menu" role="group" aria-label="检索范围筛选">
                <p className="filter-menu-title">标签<small>命中任意一个</small></p>
                {tagOptions.length === 0 ? (
                  <p className="filter-menu-empty">还没有资料打过标签，可以到「我的知识库」给资料加上</p>
                ) : (
                  <div className="filter-chips">
                    {tagOptions.map((option) => (
                      <button
                        key={option.tag}
                        type="button"
                        className={`filter-chip${filters.tags.includes(option.tag) ? " selected" : ""}`}
                        aria-pressed={filters.tags.includes(option.tag)}
                        onClick={() => toggleTag(option.tag)}
                      >
                        #{option.tag}
                        <small>{option.count}</small>
                      </button>
                    ))}
                  </div>
                )}
                <p className="filter-menu-title">资料类型<small>命中任意一个</small></p>
                <div className="filter-chips">
                  {DOCUMENT_TYPES.map((type) => (
                    <button
                      key={type}
                      type="button"
                      className={`filter-chip${filters.docTypes.includes(type) ? " selected" : ""}`}
                      aria-pressed={filters.docTypes.includes(type)}
                      onClick={() => toggleDocType(type)}
                    >
                      {type}
                    </button>
                  ))}
                </div>
                <p className="filter-menu-title">生效日期</p>
                <div className="filter-range">
                  <input
                    type="date"
                    value={filters.from}
                    max={filters.to || undefined}
                    aria-label="生效日期起"
                    onChange={(event) => setFilters({ ...filters, from: event.target.value })}
                  />
                  <span>至</span>
                  <input
                    type="date"
                    value={filters.to}
                    min={filters.from || undefined}
                    aria-label="生效日期止"
                    onChange={(event) => setFilters({ ...filters, to: event.target.value })}
                  />
                </div>
                <div className="filter-menu-footer">
                  <button type="button" className="filter-clear" onClick={() => setFilters(emptyChatFilters())} disabled={filterCount === 0}>
                    清除筛选
                  </button>
                  <button type="button" className="filter-done" onClick={() => setIsFilterOpen(false)}>
                    完成
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
        {settings && (
          <button
            type="button"
            className={`strict-toggle ${settings.strictMode ? "active" : ""}`}
            onClick={toggleStrictMode}
            aria-pressed={settings.strictMode}
            aria-label={`仅资料模式：${settings.strictMode ? "开" : "关"}`}
            title={settings.strictMode ? "关闭仅资料模式" : "开启仅资料模式"}
          >
            <ShieldCheck size={14} />
            <span>仅资料：{settings.strictMode ? "开" : "关"}</span>
          </button>
        )}
        <ChatStageStatus />
      </div>
      <div className="chat-workspace">
        <section className="chat-thread-shell" aria-label="AI 对话">
          <MyRuntimeProvider key={threadKey} initialMessages={initialMessages}>
            <PendingQuestion />
            <Thread components={{ Welcome: ChatWelcome }} />
          </MyRuntimeProvider>
        </section>
      </div>
      <FeedbackDialog />
      <FeedbackNotice />
    </div>
  );
}

// 把从别处带来的问题（如文档摘要里的推荐问题）填进输入框；不自动发送，让用户确认后再发
function PendingQuestion() {
  const aui = useAui();
  const pending = useChatStore((state) => state.pendingQuestion);
  useEffect(() => {
    if (pending === null) return;
    aui.composer.setText(pending);
    useChatStore.getState().setPendingQuestion(null);
  }, [pending, aui]);
  return null;
}

// 检索 / 精排 / 生成三个阶段的状态条：让用户知道慢在哪一步，而不是只看到一个转圈
function ChatStageStatus() {
  const stage = useChatStore((state) => state.stage);
  if (!stage) return null;
  const label =
    stage.name === "retrieving"
      ? "正在检索资料…"
      : stage.name === "reranking"
        ? "正在精排候选片段…"
        : stage.hits
          ? `已找到 ${stage.hits} 个片段，正在生成回答…`
          : "知识库中没有检索到相关资料，正在生成回答…";
  return (
    <div className="chat-stage" role="status" aria-live="polite">
      <span className="chat-stage-dot" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

function ChatWelcome() {
  const aui = useAui();
  const prompts = [
    "总结一篇资料的核心观点",
    "解释一个复杂概念",
    "从笔记中提炼关键要点",
    "比较两个相关的技术方案",
  ];
  return (
    <div className="chat-welcome">
      <span className="chat-welcome-mark">
        <Sparkles size={21} />
      </span>
      <h2>今天想探索什么？</h2>
      <p>我可以基于你的知识库回答问题、解释概念，或帮你整理思路。</p>
      <div className="prompt-grid">
        {prompts.map((p) => (
          <button key={p} type="button" onClick={() => void aui.composer.setText(p)}>
            {p}
          </button>
        ))}
      </div>
    </div>
  );
}
