import { afterEach, expect, test, vi } from "vitest";
import { streamChat, type ChatEvent } from "@/lib/api";

const encoder = new TextEncoder();

// 把任意文本包装成一个可读流，顺便覆盖事件被拆到两个网络分片的情况
const streamOf = (chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

test("解析阶段事件，忽略心跳注释，并正确处理跨分片的事件", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(
        streamOf([
          'data: {"type":"stage","stage":"retrieving"}\n\n',
          ": ping\n\n",
          // 事件被拆成两个分片，解析器必须先缓冲再拼
          'data: {"type":"stage","stage":"gene',
          'rating","hits":3}\n\n',
          'data: {"type":"delta","text":"你好"}\n\n',
          'data: {"type":"saved","messageId":42}\n\n',
          'data: {"type":"done"}\n\n',
        ]),
        { status: 200 },
      ),
    ),
  );

  const events: ChatEvent[] = [];
  for await (const event of streamChat(
    [{ role: "user", content: "问题" }],
    [],
    null,
    { tags: [], docTypes: [], from: "", to: "" },
    new AbortController().signal,
  )) {
    events.push(event);
  }

  expect(events).toEqual([
    { type: "stage", stage: "retrieving" },
    { type: "stage", stage: "generating", hits: 3 },
    { type: "delta", text: "你好" },
    { type: "saved", messageId: 42 },
    { type: "done" },
  ]);
});

// 只关心请求体，把响应当成一个空事件流消费掉
const bodyOf = async (filters: { tags: string[]; docTypes: string[]; from: string; to: string }) => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(streamOf(['data: {"type":"done"}\n\n']), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const events: ChatEvent[] = [];
  for await (const event of streamChat(
    [{ role: "user", content: "问题" }],
    [3],
    null,
    filters,
    new AbortController().signal,
  )) {
    events.push(event);
  }
  return JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string) as Record<string, unknown>;
};

test("筛选条件为空时不带 filters 字段", async () => {
  const body = await bodyOf({ tags: [], docTypes: [], from: "", to: "" });
  expect(body).toEqual({ messages: [{ role: "user", content: "问题" }], knowledgeBaseIds: [3], conversationId: null });
});

test("筛选条件非空时原样带上，只传填了的那几项", async () => {
  const body = await bodyOf({ tags: ["财报"], docTypes: [], from: "2026-01-01", to: "" });
  expect(body.filters).toEqual({ tags: ["财报"], from: "2026-01-01" });
});
