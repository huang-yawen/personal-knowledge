// 问答耗时聚合：把散在每条 JSON 日志里的分段耗时汇总成 p50/p95，
// 否则「慢」永远只能靠逐行翻日志拍脑袋。
//
// 刻意做成进程内环形缓冲、不落库、不开 HTTP 端点：
//   - 不落库：这是运维观测数据，不需要持久化，也不该占用数据库写入
//   - 不开端点：避免引入鉴权/限流/路由的额外风险，需要时再单独立项
// 定期打印一条汇总日志，直接用 journalctl grep 就能看。

// 保留最近多少条样本：约等于最近的问答次数，足够看趋势又不占内存
const WINDOW = 200;

// 每累计这么多条打印一次汇总，避免每条都打、把日志刷爆
const FLUSH_EVERY = 20;

type Sample = {
  retrievalMs: number | null;
  firstTokenMs: number | null;
  followupMs: number | null;
  totalMs: number;
};

const buffer: Sample[] = [];
let sinceFlush = 0;

// 取分位数；空数组返回 null，调用方负责跳过
const percentile = (sorted: number[], p: number): number | null => {
  if (sorted.length === 0) return null;
  // 最近秩法：位置 = ceil(p * n) - 1，夹在 [0, n-1]
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
};

// 对某个字段汇总 p50/p95/均值；忽略 null（例如没开精排时 followupMs 可能缺）
const summarizeField = (samples: Sample[], pick: (sample: Sample) => number | null) => {
  const values = samples
    .map(pick)
    .filter((value): value is number => value !== null && Number.isFinite(value))
    .sort((a, b) => a - b);
  if (values.length === 0) return null;
  const sum = values.reduce((acc, value) => acc + value, 0);
  return {
    count: values.length,
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    avg: Math.round(sum / values.length),
  };
};

/**
 * 记录一条问答的耗时。累计到阈值时打印一次汇总，日志格式与现有 JSON 行一致（event=chat_metrics）。
 * 调用方应在 finally 里调用，保证中止、报错的请求也计入。
 */
export const recordChatMetrics = (sample: Sample): void => {
  buffer.push(sample);
  // 环形：超出窗口就丢掉最旧的，内存占用恒定为 WINDOW 条
  if (buffer.length > WINDOW) buffer.shift();
  sinceFlush += 1;
  if (sinceFlush < FLUSH_EVERY) return;
  sinceFlush = 0;

  console.log(
    JSON.stringify({
      event: "chat_metrics",
      window: buffer.length,
      // 单位统一用毫秒；p50/p95 比均值更能反映「大多数人有多快」和「最慢的那批有多慢」
      totalMs: summarizeField(buffer, (item) => item.totalMs),
      retrievalMs: summarizeField(buffer, (item) => item.retrievalMs),
      firstTokenMs: summarizeField(buffer, (item) => item.firstTokenMs),
      followupMs: summarizeField(buffer, (item) => item.followupMs),
    }),
  );
};
