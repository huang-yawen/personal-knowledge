#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
个人知识库 Ragas 评估脚本（v2）

做两件事：
  1. 采集：把 dataset.json 里的问题逐条发给 /api/chat，拿到回答、检索上下文和引用；
  2. 打分：用 Ragas 4.x 的指标做 LLM-as-judge 打分，输出汇总、分题型报表和低分诊断。

用法（在项目根目录或任意目录都行）：

  python server/eval/ragas_test.py                  # 全量 80 条
  python server/eval/ragas_test.py --limit 5        # 先跑 5 条试水，确认链路通
  python server/eval/ragas_test.py --collect-concurrency 8   # 采集并发调到 8（后端扛得住时）
  python server/eval/ragas_test.py --type literal   # 只跑某一题型（可逗号分隔多个）
  python server/eval/ragas_test.py --no-score       # 只采集回答，不打分（省裁判费用）
  python server/eval/ragas_test.py --reuse          # 复用上次采集结果，只重新打分（调指标时用）

依赖（本机 Python 3.10+）：
  pip install -r server/eval/requirements.txt
  只装 ragas 也可以：pip install "ragas>=0.3" aiohttp openai instructor

配置：
  默认自动读 server/.env，复用项目自己的 DEEPSEEK_* 和 EMBEDDING_*，不用再手工 export。
  可用环境变量覆盖（同名变量优先于 .env）：
    EVAL_API_BASE                 后端地址，默认 http://127.0.0.1:3001/api
    EVAL_USERNAME / EVAL_PASSWORD 评估账号，默认 demo / demo-readonly
    EVAL_KB_IDS                   知识库 id，默认读 dataset.json 的 knowledgeBaseIds
    RAGAS_JUDGE_API_KEY / RAGAS_JUDGE_BASE_URL / RAGAS_JUDGE_MODEL
                                  裁判模型，默认沿用项目对话模型（DEEPSEEK_*）
    RAGAS_EMBEDDING_API_KEY / RAGAS_EMBEDDING_BASE_URL / RAGAS_EMBEDDING_MODEL
                                  向量模型（answer_relevancy / answer_correctness 要用），
                                  默认沿用项目 embedding 配置（硅基流动 bge-m3）
    RAGAS_COLLECT_CONCURRENCY     采集阶段同时提问的条数，默认 4
    RAGAS_CASE_CONCURRENCY        同时打分的用例数，默认 2
    RAGAS_METRIC_CONCURRENCY      同一用例内同时跑的指标数，默认 3
    RAGAS_CACHE                   0 关闭裁判应答缓存，默认开启（server/eval/.ragas_cache）
    RAGAS_JUDGE_TEMPERATURE       裁判采样温度，默认 0（同一批数据可复现）
    RAGAS_JUDGE_MAX_TOKENS        裁判单次输出上限，默认 4096（太小会把 JSON 截断）
    RAGAS_JUDGE_THINKING          auto/off/on：推理模型默认关思考（auto 时对 deepseek 关），
                                  否则 token 全花在 reasoning 上，裁判永远拿不到 JSON

为什么旧版总是失败（这一版逐条修掉）：
  1. aiohttp 默认 CookieJar 不保存 127.0.0.1 这类 IP 主机下发的 cookie，登录明明 200，
     后续 /api/chat 全是 401 → 回答全空。这里用 CookieJar(unsafe=True)，并在预检里用
     /auth/me 显式验证会话真的带上了。
  2. 旧版只认 "data: " 前缀、不处理心跳注释（": ping"）、不处理 error 事件、每个网络块
     单独 decode（中文会被截断成乱码）。这里用增量解码 + 标准 SSE 解析，服务端推 error
     事件时直接抛出原因，而不是静默变成空回答。
  3. 旧版把失败用例也塞进数据集（answer=""、contexts=[]），Ragas 给出 NaN，后面
     df.groupby("type") 拿不到列直接崩。这里失败/不适用的指标记为 None，单独记录原因，
     报告里能看到每条为什么没分数。
  4. 旧版用 ragas.metrics 旧接口且只配了 OPENAI_*：DeepSeek 没有 embedding 接口，
     answer_relevancy / answer_correctness 必然 500/404。这里用 ragas 4.x collections
     指标，judge 和 embedding 显式分开配置。
  5. 旧版用 chat 的 sources 当上下文，但 sources 只包含模型「真的用 [n] 引用到」的分块，
     没有引用时上下文为空 → context_* 全部 NaN。这里优先用 saved 事件里的
     retrievalMeta.chunks（进入提示词的全部资料），再按 chunkId 回查正文。
  6. 旧版串行跑分：一条 10~15 次裁判调用，80 条要一两个小时。这里用例 + 指标并发，
     并给裁判加磁盘缓存，重跑同一批数据几乎不用再花钱。
  7. demo 账号每日额度默认只有 3 万 token，80 条问答必然半路 429「今日模型额度已用完」。
     预检会按剩余额度估算并提前拦下；中途被限流也会保留已完成的部分并给出建议。
"""

from __future__ import annotations

import argparse
import asyncio
import codecs
import json
import os
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

EVAL_DIR = Path(__file__).resolve().parent
DATASET_PATH = EVAL_DIR / "dataset.json"
REPORT_PATH = EVAL_DIR / "ragas_report.json"
CACHE_DIR = EVAL_DIR / ".ragas_cache"

METRIC_NAMES = ("faithfulness", "answer_relevancy", "context_precision", "context_recall", "answer_correctness")
METRIC_LABELS = {
    "faithfulness": "忠实度",
    "answer_relevancy": "答案相关性",
    "context_precision": "上下文精确率",
    "context_recall": "上下文召回率",
    "answer_correctness": "答案正确性",
}
METRIC_SHORT = {
    "faithfulness": "faith",
    "answer_relevancy": "relev",
    "context_precision": "cprec",
    "context_recall": "crec",
    "answer_correctness": "corr",
}
# 服务端把底层故障包成 error 事件，这几类基本都是环境问题，重试没意义
INFRA_HINTS = ("检索资料失败", "模型服务请求失败", "嵌入服务请求失败", "向量库")


# ==================== 输出与配置 ====================


def enable_utf8_console() -> None:
    """Windows 控制台/管道默认是 GBK，打印 emoji 和部分汉字会 UnicodeEncodeError。

    line_buffering 是为后台运行准备的：输出被重定向到管道时 Python 默认整块缓冲，
    跑十几分钟都看不到一行进度。
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
        except Exception:  # 老 Python 或被重定向到不支持的对象时忽略
            pass


def load_env_file(path: Path) -> None:
    """读 .env，但不覆盖已经存在的环境变量（命令行/IDE 里的优先）。"""
    try:
        text = path.read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        return
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


def env_first(*names: str) -> str | None:
    for name in names:
        value = os.getenv(name)
        if value and value.strip():
            return value.strip()
    return None


def env_int(name: str, fallback: int) -> int:
    try:
        value = int(os.getenv(name, ""))
    except (TypeError, ValueError):
        return fallback
    return value if value > 0 else fallback


@dataclass
class Settings:
    api_base: str
    username: str
    password: str
    kb_ids: list[int] | None
    judge_api_key: str
    judge_base_url: str
    judge_model: str
    embed_api_key: str
    embed_base_url: str
    embed_model: str
    timeout: float = 180.0
    # 采集阶段同时提问的条数；collect() 读这个值而不是直接读环境变量，
    # 这样命令行 --collect-concurrency 和环境变量可以统一在 Settings 里处理
    collect_concurrency: int = 4
    case_concurrency: int = 2
    metric_concurrency: int = 3
    use_cache: bool = True
    max_context_chars: int = 8_000

    @classmethod
    def from_env(cls, args: argparse.Namespace) -> "Settings":
        load_env_file(EVAL_DIR.parent / ".env")
        judge_key = env_first("RAGAS_JUDGE_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_API_KEY")
        judge_base = env_first("RAGAS_JUDGE_BASE_URL", "OPENAI_API_BASE", "OPENAI_BASE_URL", "DEEPSEEK_BASE_URL")
        judge_model = env_first("RAGAS_JUDGE_MODEL", "OPENAI_MODEL_NAME", "DEEPSEEK_MODEL")
        embed_key = env_first("RAGAS_EMBEDDING_API_KEY", "EMBEDDING_API_KEY", "OPENAI_API_KEY")
        embed_base = env_first("RAGAS_EMBEDDING_BASE_URL", "EMBEDDING_BASE_URL", "OPENAI_API_BASE", "OPENAI_BASE_URL")
        embed_model = env_first("RAGAS_EMBEDDING_MODEL", "EMBEDDING_MODEL", "OPENAI_EMBEDDING_MODEL")

        settings = cls(
            api_base=(args.api_base or env_first("EVAL_API_BASE") or "http://127.0.0.1:3001/api").rstrip("/"),
            username=args.username or env_first("EVAL_USERNAME") or "demo",
            password=args.password or env_first("EVAL_PASSWORD") or "demo-readonly",
            kb_ids=_parse_id_list(env_first("EVAL_KB_IDS")) if env_first("EVAL_KB_IDS") else None,
            judge_api_key=args.judge_key or judge_key or "",
            judge_base_url=(args.judge_base or judge_base or "https://api.openai.com/v1").rstrip("/"),
            judge_model=args.judge_model or judge_model or "gpt-4o-mini",
            embed_api_key=embed_key or judge_key or "",
            embed_base_url=(embed_base or judge_base or "https://api.openai.com/v1").rstrip("/"),
            embed_model=embed_model or "text-embedding-3-small",
            timeout=float(args.timeout or env_int("EVAL_TIMEOUT", 180)),
            collect_concurrency=args.collect_concurrency or env_int("RAGAS_COLLECT_CONCURRENCY", 4),
            case_concurrency=args.case_concurrency or env_int("RAGAS_CASE_CONCURRENCY", 2),
            metric_concurrency=args.metric_concurrency or env_int("RAGAS_METRIC_CONCURRENCY", 3),
            use_cache=(os.getenv("RAGAS_CACHE", "1") not in ("0", "false", "False")),
            max_context_chars=env_int("RAGAS_MAX_CONTEXT_CHARS", 8_000),
        )
        return settings


def _parse_id_list(raw: str | None) -> list[int] | None:
    if not raw:
        return None
    ids = []
    for part in raw.replace("，", ",").split(","):
        part = part.strip()
        if part.isdigit():
            ids.append(int(part))
    return ids or None


# ==================== 后端接口 ====================


class FatalError(RuntimeError):
    """继续跑下去也没意义（没登录、额度用完、向量库挂了……）。"""


class ChatError(RuntimeError):
    """单个用例失败，可以跳过。"""


class RateLimited(RuntimeError):
    def __init__(self, message: str, retry_after: int | None = None):
        super().__init__(message)
        self.retry_after = retry_after


@dataclass
class ChatReply:
    answer: str
    sources: list[dict]
    chunks: list[dict]
    tokens: int | None
    ms: int
    retrievalMeta: dict | None = None


def parse_sse_block(block: str) -> dict | None:
    """一个 SSE 事件块 -> JSON；注释行（": ping"）和非 JSON 一律忽略。"""
    data_lines: list[str] = []
    for line in block.split("\n"):
        line = line.rstrip()
        if not line or line.startswith(":"):
            continue
        if not line.startswith("data:"):
            continue
        # 规范允许 "data:xxx" 和 "data: xxx" 两种写法
        data_lines.append(line[5:].lstrip(" "))
    if not data_lines:
        return None
    payload = "\n".join(data_lines).strip()
    if not payload or payload == "[DONE]":
        return None
    try:
        event = json.loads(payload)
    except json.JSONDecodeError:
        return None
    return event if isinstance(event, dict) else None


class Backend:
    """把 /api 的几个接口包成好用一点的异步方法。"""

    def __init__(self, settings: Settings, session: "aiohttp.ClientSession"):
        self.settings = settings
        self.session = session
        self._doc_chunks: dict[int, dict[int, str]] = {}

    # ---------- 基础请求 ----------

    async def _json(self, resp: "aiohttp.ClientResponse") -> Any:
        try:
            return await resp.json(content_type=None)
        except Exception:
            text = await resp.text()
            return {"error": text[:300]}

    async def health(self) -> dict:
        async with self.session.get(f"{self.settings.api_base}/health") as resp:
            body = await self._json(resp)
            if resp.status != 200:
                raise FatalError(f"后端健康检查失败（HTTP {resp.status}）：{body}")
            return body

    async def login(self) -> dict:
        payload = {"username": self.settings.username, "password": self.settings.password}
        async with self.session.post(f"{self.settings.api_base}/auth/login", json=payload) as resp:
            body = await self._json(resp)
            if resp.status != 200:
                raise FatalError(f"登录失败（HTTP {resp.status}）：{body.get('error') if isinstance(body, dict) else body}")
            return body

    async def me(self) -> dict:
        async with self.session.get(f"{self.settings.api_base}/auth/me") as resp:
            body = await self._json(resp)
            if resp.status != 200:
                raise FatalError(f"会话没有生效（HTTP {resp.status}）：{body}")
            return body

    async def knowledge_bases(self) -> list[dict]:
        async with self.session.get(f"{self.settings.api_base}/knowledge-bases") as resp:
            body = await self._json(resp)
            if resp.status != 200:
                raise FatalError(f"读取知识库失败（HTTP {resp.status}）：{body}")
            return body if isinstance(body, list) else []

    async def stats(self) -> dict:
        async with self.session.get(f"{self.settings.api_base}/stats") as resp:
            body = await self._json(resp)
            return body if resp.status == 200 and isinstance(body, dict) else {}

    # ---------- 问答 ----------

    async def ask(self, messages: list[dict]) -> ChatReply:
        payload = {"messages": messages, "knowledgeBaseIds": self.settings.kb_ids or []}
        started = time.monotonic()
        async with self.session.post(f"{self.settings.api_base}/chat", json=payload) as resp:
            if resp.status == 429:
                retry_after = resp.headers.get("Retry-After")
                body = await self._json(resp)
                message = body.get("error") if isinstance(body, dict) else str(body)
                raise RateLimited(str(message or "请求被限流"), int(retry_after) if str(retry_after or "").isdigit() else None)
            if resp.status != 200:
                text = await resp.text()
                raise ChatError(f"/api/chat HTTP {resp.status}：{text[:200]}")
            answer, sources, chunks, tokens, retrievalMeta = await self._read_stream(resp)
        return ChatReply(answer=answer, sources=sources, chunks=chunks, tokens=tokens, ms=int((time.monotonic() - started) * 1000), retrievalMeta=retrievalMeta)

    async def _read_stream(self, resp: "aiohttp.ClientResponse") -> tuple[str, list[dict], list[dict], int | None, dict | None]:
        parts: list[str] = []
        sources: list[dict] = []
        chunks: list[dict] = []
        tokens: int | None = None
        retrievalMeta: dict | None = None
        decoder = codecs.getincrementaldecoder("utf-8")("replace")  # 跨块的中文不会被截断
        buffer = ""
        finished = False
        async for raw in resp.content.iter_any():
            buffer += decoder.decode(raw)
            if "\r" in buffer:
                buffer = buffer.replace("\r\n", "\n").replace("\r", "\n")
            while not finished:
                index = buffer.find("\n\n")
                if index < 0:
                    break
                block, buffer = buffer[:index], buffer[index + 2 :]
                event = parse_sse_block(block)
                if event is None:
                    continue
                etype = event.get("type")
                if etype == "delta":
                    parts.append(event.get("text") or "")
                elif etype == "sources":
                    sources = event.get("sources") or []
                elif etype == "saved":
                    meta = event.get("retrievalMeta") or {}
                    chunks = meta.get("chunks") or chunks
                    retrievalMeta = meta
                elif etype == "error":
                    raise ChatError(str(event.get("message") or "服务端返回未知错误"))
                elif etype == "done":
                    tokens = (event.get("usage") or {}).get("total_tokens")
                    finished = True
            if finished:
                break
        return "".join(parts).strip(), sources, chunks, tokens, retrievalMeta

    # ---------- 上下文 ----------

    async def document_chunks(self, document_id: int) -> dict[int, str]:
        """阅读接口能按文档拿到全部分块正文，用它把 chunkId 还原成文本。"""
        cached = self._doc_chunks.get(document_id)
        if cached is not None:
            return cached
        mapping: dict[int, str] = {}
        try:
            async with self.session.get(f"{self.settings.api_base}/documents/{document_id}/chunks") as resp:
                if resp.status == 200:
                    body = await self._json(resp)
                    for chunk in (body.get("chunks") or []) if isinstance(body, dict) else []:
                        mapping[int(chunk.get("id"))] = chunk.get("content") or ""
        except Exception as exc:  # 拿不到就退回 sources，不影响主流程
            print(f"   ⚠️  读取文档 {document_id} 的分块失败：{type(exc).__name__}: {exc}")
        self._doc_chunks[document_id] = mapping
        return mapping

    async def build_contexts(self, reply: ChatReply) -> list[str]:
        """
        拼出「真正进入提示词」的上下文。

        顺序以 retrievalMeta.chunks 为准（就是提示词里的 [1][2][3]…）；
        被模型引用到的分块能从 sources 拿到带父段上下文的 contextContent，优先用；
        没被引用的分块用阅读接口按 chunkId 回查正文。
        """
        cited = {int(source.get("chunkId", 0)): source for source in reply.sources if source.get("chunkId")}
        contexts: list[str] = []
        seen: set[str] = set()

        def push(text: str | None) -> None:
            if not text:
                return
            text = text.strip()
            if not text or text in seen:
                return
            seen.add(text)
            contexts.append(text[: self.settings.max_context_chars])

        for chunk in reply.chunks:
            chunk_id = int(chunk.get("chunkId", 0))
            source = cited.get(chunk_id)
            if source and (source.get("contextContent") or source.get("content")):
                push(source.get("contextContent") or source.get("content"))
                continue
            document_id = int(chunk.get("documentId", 0))
            if document_id:
                push((await self.document_chunks(document_id)).get(chunk_id))
        # 服务端没回 retrievalMeta 时，只能用引用到的来源兜底
        if not contexts:
            for source in reply.sources:
                push(source.get("contextContent") or source.get("content"))
        return contexts


def is_infra_error(message: str) -> bool:
    return any(hint in message for hint in INFRA_HINTS)


async def ask_with_retry(backend: Backend, messages: list[dict], attempts: int = 3) -> ChatReply:
    last_error: Exception | None = None
    for attempt in range(1, attempts + 1):
        try:
            return await backend.ask(messages)
        except RateLimited as exc:
            text = str(exc)
            if "额度" in text:  # 每日 token 额度用完，今晚都跑不了
                raise FatalError(f"{text}；请换一个有额度的账号（EVAL_USERNAME/EVAL_PASSWORD），或调大 LIMIT_DEMO_DAILY_TOKENS 后重启后端") from exc
            wait = exc.retry_after or 30
            print(f"   ⏳ 被限流（{text}），等待 {wait}s 后重试")
            await asyncio.sleep(wait)
            last_error = exc
        except (ChatError, asyncio.TimeoutError, OSError) as exc:
            last_error = exc
            message = str(exc)
            if "HTTP 401" in message or "HTTP 403" in message:
                raise FatalError(f"后端调用模型服务鉴权失败：{message}；请检查 server/.env 的 DEEPSEEK_API_KEY") from exc
            if is_infra_error(message):
                raise  # 向量库/模型服务不可用，逐条重试只会更慢，交给上层统计连续失败
            if attempt < attempts:
                await asyncio.sleep(2 * attempt)
    raise last_error or ChatError("未知错误")


# ==================== 数据集与用例 ====================


@dataclass
class Case:
    id: str
    type: str
    question: str
    reference: str
    answer: str = ""
    contexts: list[str] = field(default_factory=list)
    error: str | None = None
    ms: int = 0
    tokens: int | None = None
    followupOf: str | None = None
    generalKnowledgeCitations: int = 0
    metrics: dict[str, float | None] = field(default_factory=lambda: {name: None for name in METRIC_NAMES})
    bad_metrics: dict[str, str] = field(default_factory=dict)
    skipped: dict[str, str] = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "type": self.type,
            "question": self.question,
            "reference": self.reference,
            "answer": self.answer,
            "contexts": self.contexts,
            "error": self.error,
            "ms": self.ms,
            "tokens": self.tokens,
            "followupOf": self.followupOf,
            "generalKnowledgeCitations": self.generalKnowledgeCitations,
            "metrics": self.metrics,
            "metricErrors": self.bad_metrics,
            "skipped": self.skipped,
        }

    @classmethod
    def from_dict(cls, data: dict) -> "Case":
        return cls(
            id=str(data.get("id") or ""),
            type=str(data.get("type") or "unknown"),
            question=str(data.get("question") or data.get("user_input") or ""),
            reference=str(data.get("reference") or data.get("groundTruth") or data.get("ground_truth") or ""),
            answer=str(data.get("answer") or data.get("response") or ""),
            contexts=[str(item) for item in (data.get("contexts") or data.get("retrieved_contexts") or [])],
            error=data.get("error"),
            ms=int(data.get("ms") or 0),
            tokens=data.get("tokens"),
            followupOf=data.get("followupOf"),
            generalKnowledgeCitations=int(data.get("generalKnowledgeCitations") or 0),
            metrics={name: (data.get("metrics") or {}).get(name) for name in METRIC_NAMES},
            bad_metrics=dict(data.get("metricErrors") or {}),
            skipped=dict(data.get("skipped") or {}),
        )


def load_cases(limit: int | None = None, types: list[str] | None = None, ids: list[str] | None = None) -> tuple[list[Case], dict]:
    try:
        raw = json.loads(DATASET_PATH.read_text(encoding="utf-8-sig"))
    except FileNotFoundError as exc:
        raise FatalError(f"找不到评估集：{DATASET_PATH}") from exc
    except json.JSONDecodeError as exc:
        raise FatalError(f"评估集不是合法 JSON：{DATASET_PATH}（{exc}）") from exc

    meta = {key: raw.get(key) for key in ("version", "userId", "knowledgeBaseIds") if key in raw}
    cases: list[Case] = []
    for index, item in enumerate(raw.get("cases") or [], 1):
        question = item.get("question") or item.get("user_input")
        if not question:
            continue
        cases.append(
            Case(
                id=str(item.get("id") or f"case_{index}"),
                type=str(item.get("type") or "unknown"),
                question=str(question),
                reference=str(item.get("goldenAnswer") or item.get("reference") or ""),
            )
        )
    if types:
        wanted = {item.lower() for item in types}
        cases = [case for case in cases if case.type.lower() in wanted]
    if ids:
        wanted_ids = {item.lower() for item in ids}
        cases = [case for case in cases if case.id.lower() in wanted_ids]
    if limit:
        cases = cases[:limit]
    return cases, meta


# ==================== 采集 ====================


async def collect(backend: Backend, cases: list[Case], settings: Settings) -> None:
    total = len(cases)
    started = time.monotonic()
    cases_by_id = {case.id: case for case in cases}

    # 并发提问：后端每条都是完整的 SSE 生成，串行跑 80 条就是一两个小时。
    # followup 只依赖上一题的 question 原文（来自 dataset.json 的静态文本），
    # 不等上一题的回答，所以并发是安全的。默认 4，太小没收益，太大容易撞限流。
    concurrency = settings.collect_concurrency
    sem = asyncio.Semaphore(concurrency)

    fatal = asyncio.Event()          # 一旦 set，停止派发新任务
    fatal_errors: list[BaseException] = []
    lock = asyncio.Lock()            # 保护 state / 打印 / fatal_errors
    state = {"done": 0, "infra": 0}  # done 只统计成功；infra 是连续底层故障数

    async def handle(index: int, case: Case) -> None:
        if fatal.is_set():
            return

        # followup 用例：把上一轮问题作为历史消息带上，与线上多轮对话保持一致
        messages: list[dict] = [{"role": "user", "content": case.question}]
        if case.followupOf:
            prev = cases_by_id.get(case.followupOf)
            if prev:
                messages.insert(0, {"role": "user", "content": prev.question})

        async with sem:
            if fatal.is_set():
                return
            try:
                reply = await ask_with_retry(backend, messages)
            except FatalError as exc:
                async with lock:
                    if not fatal.is_set():
                        fatal_errors.append(exc)
                        fatal.set()
                return
            except Exception as exc:
                message = f"{type(exc).__name__}: {exc}"
                case.error = message[:500]
                infra = is_infra_error(message)
                async with lock:
                    if infra:
                        state["infra"] += 1
                        if state["infra"] >= 3 and not fatal.is_set():
                            fatal_errors.append(
                                FatalError(
                                    f"累计 {state['infra']} 条底层故障（{message}）。\n"
                                    "   检索依赖 Qdrant 和 MySQL，请先确认两者都在跑：\n"
                                    "     • Qdrant：curl http://127.0.0.1:6333/collections\n"
                                    "     • 后端健康检查：GET /api/health（db 应为 up）"
                                )
                            )
                            fatal.set()
                    # 失败日志也放锁内：并发时多行报错才不会交错成看不懂的样子
                    print(f"[{index:>3}/{total}] {case.id:<4} ✗ {message[:160]}")
                return

            case.answer = reply.answer
            case.ms = reply.ms
            case.tokens = reply.tokens
            if reply.retrievalMeta:
                case.generalKnowledgeCitations = int(reply.retrievalMeta.get("generalKnowledgeCitations", 0) or 0)
            try:
                case.contexts = await backend.build_contexts(reply)
            except Exception as exc:
                case.error = f"整理上下文失败：{type(exc).__name__}: {exc}"
            if not case.answer:
                case.error = case.error or "模型没有返回内容"

            async with lock:
                state["done"] += 1
                state["infra"] = 0
                done = state["done"]
                elapsed = time.monotonic() - started
                eta = (elapsed / done) * (total - done)
                mark = "✓" if case.answer and case.contexts else "!"
                print(
                    f"[{index:>3}/{total}] {case.id:<4} {mark} 回答 {len(case.answer):>4} 字 · "
                    f"上下文 {len(case.contexts)} 段 · {case.ms / 1000:.1f}s · 剩余约 {eta / 60:.1f} 分钟"
                )

    tasks = [asyncio.create_task(handle(i, case)) for i, case in enumerate(cases, 1)]
    try:
        await asyncio.gather(*tasks)
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()

    if fatal_errors:
        raise fatal_errors[0]


# ==================== 打分 ====================


class Scorer:
    """Ragas 4.x collections 指标；judge 与 embedding 分开配置，指标之间互相隔离。"""

    def __init__(self, settings: Settings):
        self.settings = settings
        try:
            import instructor
            from openai import AsyncOpenAI
            from ragas.embeddings import OpenAIEmbeddings
            from ragas.llms import llm_factory
        except ImportError as exc:
            raise FatalError(
                f"缺少依赖：{exc}。请先执行：pip install -r server/eval/requirements.txt"
            ) from exc

        # ragas 4.x 把指标搬到了 ragas.metrics.collections（老版本只有 ragas.metrics 的全局单例）
        try:
            from ragas.metrics import collections as ragas_collections
        except ImportError:
            ragas_collections = None
        if ragas_collections is None:
            try:
                from importlib.metadata import version as package_version

                installed = package_version("ragas")
            except Exception:
                installed = "unknown"
            raise FatalError(
                f"检测到 ragas {installed}，需要 >=0.3（推荐 0.4+）。请执行：pip install -U ragas"
            )

        cache = None
        if settings.use_cache:
            try:
                from ragas.cache import DiskCacheBackend

                CACHE_DIR.mkdir(parents=True, exist_ok=True)
                cache = DiskCacheBackend(cache_dir=str(CACHE_DIR))
            except Exception as exc:
                # 以前这里把异常静默吞掉：用户以为「重跑几乎不花钱」，实际每次都全量重打分。
                # 明确打印并给出最常见的原因，否则跑一次几十分钟都不知道缓存没生效。
                print(
                    f"⚠️  裁判缓存不可用，本次打分不会命中缓存（{type(exc).__name__}: {str(exc)[:120]}）。\n"
                    "   最常见原因是没装 diskcache：pip install diskcache；也可设 RAGAS_CACHE=0 主动关闭。"
                )
                cache = None

        mode = None
        mode_name = (os.getenv("RAGAS_JUDGE_MODE") or "").strip().lower()
        if mode_name:
            mapping = {
                "json": instructor.Mode.JSON,
                "md_json": instructor.Mode.MD_JSON,
                "tools": instructor.Mode.TOOLS,
                "json_schema": instructor.Mode.JSON_SCHEMA,
            }
            mode = mapping.get(mode_name)
            if mode is None:
                print(f"⚠️  未知的 RAGAS_JUDGE_MODE={mode_name}，用模型默认值")

        judge_client = AsyncOpenAI(
            api_key=settings.judge_api_key,
            base_url=settings.judge_base_url,
            timeout=settings.timeout,
            max_retries=2,
        )
        embed_client = AsyncOpenAI(
            api_key=settings.embed_api_key,
            base_url=settings.embed_base_url,
            timeout=settings.timeout,
            max_retries=2,
        )
        kwargs: dict[str, Any] = {"provider": "openai", "client": judge_client}
        if cache is not None:
            kwargs["cache"] = cache
        if mode is not None:
            kwargs["mode"] = mode
        try:
            # 裁判要可复现：默认 temperature=0，避免同一批数据两次跑出不同分数
            kwargs["temperature"] = float(os.getenv("RAGAS_JUDGE_TEMPERATURE", "0"))
        except ValueError:
            pass
        try:
            # ragas 默认只给裁判 1024 token：长回答要先生成陈述，容易截断成
            # IncompleteOutputException（JSON 写一半），这里放宽
            kwargs["max_tokens"] = int(os.getenv("RAGAS_JUDGE_MAX_TOKENS", "4096"))
        except ValueError:
            kwargs["max_tokens"] = 4096
        # DeepSeek V4 这类推理模型会先把 token 花在 reasoning 上，JSON 永远写不完
        # （finish_reason=length、content 为空、异常叫 IncompleteOutputException）。
        # 裁判不需要思考过程，默认对 deepseek 关掉；其他服务商用 RAGAS_JUDGE_THINKING=off 手动开
        thinking = (os.getenv("RAGAS_JUDGE_THINKING") or "auto").strip().lower()
        disable_thinking = ("deepseek" in settings.judge_base_url.lower()) if thinking == "auto" else thinking in ("off", "disabled", "0", "false")
        if disable_thinking:
            kwargs["extra_body"] = {"thinking": {"type": "disabled"}}
        self.llm = llm_factory(settings.judge_model, **kwargs)
        self.embeddings = OpenAIEmbeddings(client=embed_client, model=settings.embed_model)
        self.metrics = {
            "faithfulness": ragas_collections.Faithfulness(llm=self.llm),
            "answer_relevancy": ragas_collections.AnswerRelevancy(llm=self.llm, embeddings=self.embeddings),
            "context_precision": ragas_collections.ContextPrecision(llm=self.llm),
            "context_recall": ragas_collections.ContextRecall(llm=self.llm),
            "answer_correctness": ragas_collections.AnswerCorrectness(llm=self.llm, embeddings=self.embeddings),
        }
        self._case_sem = asyncio.Semaphore(settings.case_concurrency)
        self._metric_sem = asyncio.Semaphore(settings.metric_concurrency)
        self._printed = 0
        self._print_lock = asyncio.Lock()
        self._started = time.monotonic()

    async def preflight(self) -> None:
        """先用一条最短的数据试跑一次裁判，别等采集完 80 条才发现 key 或 JSON 模式不对。"""
        try:
            await asyncio.wait_for(
                self.embeddings.aembed_text("ping"),
                timeout=60,
            )
        except Exception as exc:
            raise FatalError(
                f"向量模型不可用（{self.settings.embed_model} @ {self.settings.embed_base_url}）："
                f"{type(exc).__name__}: {str(exc)[:200]}"
            ) from exc
        try:
            await asyncio.wait_for(
                self.metrics["faithfulness"].ascore(
                    user_input="测试", response="测试", retrieved_contexts=["测试"]
                ),
                timeout=min(180, self.settings.timeout),
            )
        except Exception as exc:
            raise FatalError(
                "裁判模型不可用（{} @ {}）：{}: {}\n"
                "   DeepSeek 系接口不支持 JSON mode 时，可以设置 RAGAS_JUDGE_MODE=md_json 再试。".format(
                    self.settings.judge_model,
                    self.settings.judge_base_url,
                    type(exc).__name__,
                    str(exc)[:300],
                )
            ) from exc

    async def score(self, cases: list[Case]) -> None:
        await asyncio.gather(*(self._score_case(case) for case in cases))
        print()

    async def _score_case(self, case: Case) -> None:
        question = case.question
        answer = case.answer.strip()
        contexts = [item for item in case.contexts if item.strip()]
        reference = case.reference.strip()

        def skip(name: str, reason: str) -> None:
            case.skipped[name] = reason

        jobs: dict[str, Callable[[], Any]] = {}
        if not answer:
            for name in METRIC_NAMES:
                skip(name, "没有回答")
        else:
            if contexts:
                jobs["faithfulness"] = lambda: self.metrics["faithfulness"].ascore(
                    user_input=question, response=answer, retrieved_contexts=contexts
                )
            else:
                skip("faithfulness", "没有检索到上下文")
            jobs["answer_relevancy"] = lambda: self.metrics["answer_relevancy"].ascore(
                user_input=question, response=answer
            )
            if contexts and reference:
                jobs["context_precision"] = lambda: self.metrics["context_precision"].ascore(
                    user_input=question, reference=reference, retrieved_contexts=contexts
                )
                jobs["context_recall"] = lambda: self.metrics["context_recall"].ascore(
                    user_input=question, retrieved_contexts=contexts, reference=reference
                )
            else:
                reason = "没有检索到上下文" if not contexts else "数据集缺少标准答案"
                skip("context_precision", reason)
                skip("context_recall", reason)
            if reference:
                jobs["answer_correctness"] = lambda: self.metrics["answer_correctness"].ascore(
                    user_input=question, response=answer, reference=reference
                )
            else:
                skip("answer_correctness", "数据集缺少标准答案")
        async with self._case_sem:
            results = await asyncio.gather(*(self._run_metric(name, factory) for name, factory in jobs.items()))
        for name, value, error in results:
            if error is not None:
                case.bad_metrics[name] = error
            else:
                case.metrics[name] = round(float(value), 4)
        await self._report_case(case)

    async def _run_metric(self, name: str, factory: Callable[[], Any]) -> tuple[str, float | None, str | None]:
        async with self._metric_sem:
            try:
                result = await self._retry(factory)
                return name, float(result.value), None
            except Exception as exc:
                return name, None, f"{type(exc).__name__}: {str(exc)[:240]}"

    async def _retry(self, factory: Callable[[], Any], attempts: int = 3) -> Any:
        last: Exception | None = None
        for attempt in range(1, attempts + 1):
            try:
                return await factory()
            except Exception as exc:
                last = exc
                if attempt < attempts:
                    await asyncio.sleep(min(2 * attempt, 10))
        raise last if last else RuntimeError("unknown")

    async def _report_case(self, case: Case) -> None:
        async with self._print_lock:
            self._printed += 1
            elapsed = time.monotonic() - self._started
            eta = (elapsed / self._printed) * (self._total - self._printed) if self._total else 0
            values = " ".join(
                f"{METRIC_SHORT[name]}={'—' if case.metrics[name] is None else f'{case.metrics[name]:.2f}'}"
                for name in METRIC_NAMES
            )
            print(f"[{self._printed:>3}/{self._total}] {case.id:<4} {values} · 剩余约 {eta / 60:.1f} 分钟")

    def attach(self, total: int) -> None:
        self._total = total
        self._started = time.monotonic()


# ==================== 汇总与报告 ====================


def mean(values: list[float]) -> float | None:
    return sum(values) / len(values) if values else None


def summarize(cases: list[Case]) -> dict:
    by_type: dict[str, dict] = {}
    for case in cases:
        bucket = by_type.setdefault(case.type, {"count": 0, "metrics": {name: [] for name in METRIC_NAMES}})
        bucket["count"] += 1
        for name in METRIC_NAMES:
            value = case.metrics.get(name)
            if value is not None:
                bucket["metrics"][name].append(value)

    for bucket in by_type.values():
        bucket["metrics"] = {name: mean(values) for name, values in bucket["metrics"].items()}

    overall = {name: mean([case.metrics[name] for case in cases if case.metrics.get(name) is not None]) for name in METRIC_NAMES}
    counts = {name: sum(1 for case in cases if case.metrics.get(name) is not None) for name in METRIC_NAMES}
    return {
        "total": len(cases),
        "answered": sum(1 for case in cases if case.answer.strip()),
        "withContext": sum(1 for case in cases if case.contexts),
        "failed": sum(1 for case in cases if case.error),
        "overall": overall,
        "counts": counts,
        "byType": by_type,
    }


def build_report(cases: list[Case], settings: Settings, meta: dict, started_at: float) -> dict:
    return {
        "generatedAt": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "dataset": {
            "path": str(DATASET_PATH),
            "version": meta.get("version"),
            "knowledgeBaseIds": settings.kb_ids or meta.get("knowledgeBaseIds"),
        },
        "backend": {"apiBase": settings.api_base, "username": settings.username},
        "judge": {
            "model": settings.judge_model,
            "baseUrl": settings.judge_base_url,
            "embeddingModel": settings.embed_model,
        },
        "elapsedSeconds": round(time.monotonic() - started_at, 1),
        "summary": summarize(cases),
        "cases": [case.to_dict() for case in cases],
    }


def write_report(path: Path, report: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def load_reused_cases(path: Path) -> tuple[list[Case], dict]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8-sig"))
    except FileNotFoundError as exc:
        raise FatalError(f"没有可复用的报告：{path}") from exc
    if isinstance(raw, list):  # 兼容旧版报告（Ragas 直接 to_json 出来的数组）
        return [Case.from_dict(item) for item in raw], {}
    return [Case.from_dict(item) for item in raw.get("cases") or []], raw.get("dataset") or {}


def print_summary(report: dict, cases: list[Case]) -> None:
    summary = report["summary"]
    print("\n================= Ragas 评估结果 =================")
    print(f"用例 {summary['total']} 条 · 有回答 {summary['answered']} · 有上下文 {summary['withContext']} · 采集失败 {summary['failed']}")
    print(f"\n{'指标':<24}{'均值':>7}{'有效':>10}   中文名")
    for name in METRIC_NAMES:
        value = summary["overall"][name]
        count = summary["counts"][name]
        coverage = f"{count}/{summary['total']}"
        shown = "—" if value is None else f"{value:.3f}"
        print(f"{name:<24}{shown:>7}{coverage:>10}   {METRIC_LABELS[name]}")

    if summary["byType"]:
        print("\n按题型：")
        header = f"{'题型':<10}{'条数':>4}" + "".join(f"{METRIC_SHORT[name]:>8}" for name in METRIC_NAMES)
        print(header)
        for case_type, bucket in summary["byType"].items():
            cells = ""
            for name in METRIC_NAMES:
                value = bucket["metrics"][name]
                cells += f"{('—' if value is None else f'{value:.3f}'):>8}"
            print(f"{case_type:<10}{bucket['count']:>4}{cells}")
        print("  " + "  ".join(f"{METRIC_SHORT[name]}={name}" for name in METRIC_NAMES))

    # 缺失指标的原因分布，比一行 NaN 有用得多
    reasons: dict[str, int] = {}
    for case in cases:
        for name, reason in {**case.skipped, **case.bad_metrics}.items():
            key = f"{name}: {reason[:60]}"
            reasons[key] = reasons.get(key, 0) + 1
    if reasons:
        print("\n没有分数的原因（前 8 条）：")
        for key, count in sorted(reasons.items(), key=lambda item: -item[1])[:8]:
            print(f"  {count:>3} 次  {key}")

    # 通用知识合规率：统计通用知识段落里出现编号（被判定为编造出处）的案例
    gk_cited = [c for c in cases if (c.generalKnowledgeCitations or 0) > 0]
    if gk_cited:
        print(f"\\n通用知识违规（通用知识段落带 [编号]）：{len(gk_cited)}/{len(cases)} 条，共 {sum(c.generalKnowledgeCitations or 0 for c in cases)} 处")

    low_cases = []
    for name in METRIC_NAMES:
        scored = [(case, case.metrics[name]) for case in cases if case.metrics.get(name) is not None]
        tight = sorted(scored, key=lambda item: item[1])[:5]
        for case, value in tight:
            if value is not None and value < 0.6:
                low_cases.append((name, value, case))
    if low_cases:
        print("\n低分诊断（< 0.6，每项最多 5 条）：")
        for name, value, case in sorted(low_cases, key=lambda item: item[1])[:10]:
            print(f"  {name:<19} {value:.2f}  [{case.type}] {case.id} {case.question[:40]}")


# ==================== 主流程 ====================


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="个人知识库 Ragas 评估（采集 /api/chat + LLM-as-judge 打分）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="示例：\n"
        "  python server/eval/ragas_test.py --limit 5\n"
        "  python server/eval/ragas_test.py --type literal,table\n"
        "  python server/eval/ragas_test.py --reuse --no-score\n",
    )
    parser.add_argument("--limit", type=int, default=None, help="只跑前 N 条，试水用")
    parser.add_argument("--type", default=None, help="只跑指定题型，逗号分隔：semantic,literal,table,multi-hop,followup,negative")
    parser.add_argument("--ids", default=None, help="只跑指定用例 id，逗号分隔")
    parser.add_argument("--reuse", action="store_true", help="复用上次写出的报告，不重新提问")
    parser.add_argument("--no-score", action="store_true", help="只采集回答，不调用裁判打分")
    parser.add_argument("--out", default=str(REPORT_PATH), help=f"报告路径，默认 {REPORT_PATH}")
    parser.add_argument("--api-base", default=None, help="后端地址，默认 http://127.0.0.1:3001/api")
    parser.add_argument("--username", default=None, help="评估账号，默认 demo")
    parser.add_argument("--password", default=None, help="评估账号密码，默认 demo-readonly")
    parser.add_argument("--judge-key", default=None, help="裁判模型 API Key（默认读 .env 的 DEEPSEEK_API_KEY）")
    parser.add_argument("--judge-base", default=None, help="裁判模型 Base URL")
    parser.add_argument("--judge-model", default=None, help="裁判模型名")
    parser.add_argument("--collect-concurrency", type=int, default=None, help="采集阶段并发提问的条数，默认 4（等价于环境变量 RAGAS_COLLECT_CONCURRENCY）")
    parser.add_argument("--case-concurrency", type=int, default=None, help="并发打分的用例数，默认 2")
    parser.add_argument("--metric-concurrency", type=int, default=None, help="同一用例内并发指标数，默认 3")
    parser.add_argument("--timeout", type=float, default=None, help="单次请求超时秒数，默认 180")
    parser.add_argument("--force", action="store_true", help="额度不足时也继续")
    return parser.parse_args(argv)


async def run(args: argparse.Namespace) -> int:
    started = time.monotonic()
    settings = Settings.from_env(args)
    out_path = Path(args.out)

    print("================= 预检 =================")
    if args.reuse:
        cases, dataset_meta = load_reused_cases(out_path)
        if not cases:
            raise FatalError(f"{out_path} 里没有可用的用例数据")
        if settings.kb_ids is None:
            settings.kb_ids = dataset_meta.get("knowledgeBaseIds") or []
        print(f"✓ 复用 {out_path}（{len(cases)} 条）")
        if args.no_score:
            print("✓ --no-score：不重新打分，直接汇总")
            report = build_report(cases, settings, dataset_meta, started)
            write_report(out_path, report)
            print_summary(report, cases)
            return 0
    else:
        import aiohttp

        cases, dataset_meta = load_cases(
            limit=args.limit,
            types=[item.strip() for item in args.type.split(",") if item.strip()] if args.type else None,
            ids=[item.strip() for item in args.ids.split(",") if item.strip()] if args.ids else None,
        )
        if not cases:
            raise FatalError("过滤后没有剩余用例，检查 --type / --ids / --limit")
        if settings.kb_ids is None:
            settings.kb_ids = _parse_id_list(",".join(str(item) for item in (dataset_meta.get("knowledgeBaseIds") or []))) or []

        # CookieJar(unsafe=True)：aiohttp 默认不保存 127.0.0.1 这类 IP 主机下发的 cookie，
        # 表现为登录 200 但后续请求全部 401
        jar = aiohttp.CookieJar(unsafe=True)
        timeout = aiohttp.ClientTimeout(total=settings.timeout, connect=15, sock_read=settings.timeout)
        async with aiohttp.ClientSession(cookie_jar=jar, timeout=timeout) as session:
            backend = Backend(settings, session)
            try:
                health = await backend.health()
            except FatalError:
                raise
            except Exception as exc:
                raise FatalError(
                    f"连不上后端 {settings.api_base}（{type(exc).__name__}: {exc}）。\n"
                    "   先在 server/ 下执行 npm run dev 启动后端，或用 --api-base 指定地址。"
                ) from exc
            print(f"✓ 后端 {settings.api_base} 可用（db={health.get('db', '?')}）")
            user = await backend.login()
            print(f"✓ 登录 {settings.username}（id={user.get('id')}）")
            me = await backend.me()  # 显式确认 session cookie 真的带上了
            print(f"✓ 会话有效（{me.get('username')}）")

            kbs = await backend.knowledge_bases()
            by_id = {int(item["id"]): item for item in kbs}
            missing = [kb_id for kb_id in (settings.kb_ids or []) if kb_id not in by_id]
            if missing:
                raise FatalError(f"账号 {settings.username} 名下没有知识库 {missing}，可用的是 {sorted(by_id)}")
            for kb_id in settings.kb_ids or []:
                item = by_id[kb_id]
                print(f"✓ 知识库 {kb_id}「{item.get('name')}」{item.get('documentCount')} 份文档")
                if not item.get("documentCount"):
                    raise FatalError(f"知识库 {kb_id} 里没有文档，先上传并处理完再评估")

            stats = await backend.stats()
            tokens = stats.get("tokens") or {}
            used, limit = tokens.get("today"), tokens.get("dailyLimit")
            if isinstance(used, int) and isinstance(limit, int) and limit > 0:
                remaining = max(limit - used, 0)
                # 一次问答含检索 + 追问建议，约 2~4k token；留点余量按 2.5k 估
                need = len(cases) * 2_500
                print(f"✓ 今日额度 {used:,} / {limit:,}，剩余 {remaining:,}；本次 {len(cases)} 条约需 {need:,}")
                if remaining < need and not args.force:
                    raise FatalError(
                        f"额度不够跑完 {len(cases)} 条（还差约 {need - remaining:,} token）。\n"
                        "   三个选择：\n"
                        "     1. 先用 --limit N 跑一小批；\n"
                        "     2. 换一个普通账号：--username ... --password ...（demo 账号每日只有 3 万）；\n"
                        "     3. 调大 server/.env 的 LIMIT_DEMO_DAILY_TOKENS 后重启后端，或加 --force 硬跑（会在额度用尽处中断）。"
                    )

            print(f"\n================= 采集（{len(cases)} 条）=================")
            try:
                await collect(backend, cases, settings)
            except BaseException:
                # 采集中断（额度用完、向量库挂了、Ctrl-C）：先把已完成的落盘。
                # 不写的话跑了几十分钟的几十条回答全丢，下次还得从第 1 条重问一遍。
                done = sum(1 for case in cases if case.answer)
                if done > 0:
                    write_report(out_path, build_report(cases, settings, dataset_meta, started))
                    print(
                        f"\n⚠️  采集中断，已把完成的 {done}/{len(cases)} 条保存到 {out_path}\n"
                        "   修好问题（额度/向量库）后可以 --reuse 直接打分，或重新采集。"
                    )
                raise
            if not any(case.answer for case in cases):
                first = next((case.error for case in cases if case.error), "未知原因")
                raise FatalError(
                    f"全部 {len(cases)} 条都没拿到回答。第一条的错误：{first}\n"
                    "   先手工确认一次：curl -N -X POST http://127.0.0.1:3001/api/chat "
                    "-H 'Content-Type: application/json' -d '{\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}]}'"
                )
            if settings.kb_ids:
                print(f"知识库范围：{settings.kb_ids}")

    report = build_report(cases, settings, dataset_meta, started)
    write_report(out_path, report)  # 先落一份采集结果，打分崩了也不用重问
    print(f"\n采集结果已保存：{out_path}")

    if args.no_score:
        print("✓ --no-score：跳过打分")
        print_summary(report, cases)
        return 0

    print("\n================= 打分 =================")
    scorer = Scorer(settings)
    print(f"✓ 裁判 {settings.judge_model} @ {settings.judge_base_url}")
    print(f"✓ 向量 {settings.embed_model} @ {settings.embed_base_url}")
    if settings.use_cache:
        print(f"✓ 裁判缓存：{CACHE_DIR}")
    print("检查裁判与向量模型是否可用（一次很短的调用）...")
    await scorer.preflight()
    print(
        f"✓ 可用；并发：采集 {settings.collect_concurrency} 条 × 用例 {settings.case_concurrency} × 指标 {settings.metric_concurrency}"
    )
    print("提示：一条要 10~15 次裁判调用，慢是正常的；重跑同样数据会命中缓存。\n")
    scorer.attach(len(cases))
    await scorer.score(cases)

    report = build_report(cases, settings, dataset_meta, started)
    write_report(out_path, report)
    print_summary(report, cases)
    scored = sum(1 for case in cases if any(value is not None for value in case.metrics.values()))
    print(f"\n详细报告：{out_path}")
    return 0 if scored else 1


def main(argv: list[str] | None = None) -> int:
    enable_utf8_console()
    args = parse_args(argv)
    try:
        return asyncio.run(run(args))
    except FatalError as exc:
        print(f"\n✗ {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("\n已中断；采集中断时会把已完成的用例落盘，打分中途中断可加 --reuse 复用上次报告", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
