import "../core/env.js";

import { tavily } from "@tavily/core";

import { recordSearchUrls } from "./search-cache.js";

const MAX_RESULTS = 10;
/** 单条摘要上限：只保留判断相关性所需的长度，避免 20 条结果撑爆上下文。 */
const SEARCH_SNIPPET_LIMIT = 500;
/** 一次 web_search 最多并发执行的查询数。 */
const MAX_QUERIES = 3;
const PLACEHOLDER_API_KEY = "你的key";
/** 搜索接口的硬性上限，避免 Tavily 无响应时整轮对话卡死。 */
const SEARCH_TIMEOUT_MS = 30_000;

/**
 * 默认使用 basic 深度：advanced 会显著变慢并消耗更多额度，
 * 对「先拿到候选 URL，再并发 web_fetch 读正文」的流程收益很小。
 * 需要更深召回时可在 .env 中设置 TAVILY_SEARCH_DEPTH=advanced。
 */
const SEARCH_DEPTH: "basic" | "advanced" =
  process.env.TAVILY_SEARCH_DEPTH?.trim().toLowerCase() === "advanced"
    ? "advanced"
    : "basic";

interface QueryOutcome {
  query: string;
  ok: boolean;
  text?: string;
  urls: string[];
  error?: string;
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label}超时（${ms}ms）`));
    }, ms);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * 解析搜索入参：支持单个查询，也支持用换行 / `|` 分隔的多个查询。
 * 多个查询会并发执行，适合同时搜「历史背景」和「最新动态」。
 */
function parseQueries(input: string): string[] {
  const trimmed = input.trim();

  if (!trimmed) {
    throw new Error("搜索关键词为空");
  }

  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);

      if (Array.isArray(parsed)) {
        const queries = parsed
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter(Boolean);

        if (queries.length > 0) {
          return [...new Set(queries)].slice(0, MAX_QUERIES);
        }
      }
    } catch {
      // 不是合法 JSON，按普通查询处理。
    }
  }

  return [
    ...new Set(
      trimmed
        .split(/[\n\r|｜]+/)
        .map((query) => query.trim())
        .filter(Boolean),
    ),
  ].slice(0, MAX_QUERIES);
}

function clipSnippet(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();

  return singleLine.length > SEARCH_SNIPPET_LIMIT
    ? `${singleLine.slice(0, SEARCH_SNIPPET_LIMIT)}…`
    : singleLine;
}

async function runQuery(
  // tavily 客户端的类型由 SDK 推导，这里只依赖它对 search 的签名。
  client: ReturnType<typeof tavily>,
  query: string,
): Promise<QueryOutcome> {
  try {
    const response = await withTimeout(
      client.search(query, {
        maxResults: MAX_RESULTS,
        searchDepth: SEARCH_DEPTH,
        includeAnswer: false,
        includeRawContent: false,
      }),
      SEARCH_TIMEOUT_MS,
      "Tavily 搜索",
    );
    const results = (response.results ?? []).slice(0, MAX_RESULTS);

    if (results.length === 0) {
      return { query, ok: true, urls: [], text: "没有搜索到相关结果。" };
    }

    const text = results
      .map((result, index) => {
        const publishedDate = result.publishedDate?.trim();
        const dateLine = publishedDate ? `\n发布时间：${publishedDate}` : "";

        return `${index + 1}. ${result.title}\n摘要：${clipSnippet(result.content)}\nURL：${result.url}${dateLine}`;
      })
      .join("\n\n");

    return {
      query,
      ok: true,
      text,
      urls: results.map((result) => result.url),
    };
  } catch (error) {
    return {
      query,
      ok: false,
      urls: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * 调用 Tavily 搜索，返回结果的标题、摘要和 URL。
 * 一次可以传入多个查询（换行或 `|` 分隔），并发执行；
 * 返回的 URL 会写入 search-cache，web_fetch 抓取失败时会自动续抓。
 */
export async function searchWeb(input: string): Promise<string> {
  const apiKey = process.env.TAVILY_API_KEY?.trim();

  if (!apiKey || apiKey === PLACEHOLDER_API_KEY) {
    throw new Error(
      "未配置 TAVILY_API_KEY，请在项目根目录的 .env 中填入真实的 Tavily API Key",
    );
  }

  const queries = parseQueries(input);
  const client = tavily({ apiKey });
  const outcomes = await Promise.all(
    queries.map((query) => runQuery(client, query)),
  );
  const succeeded = outcomes.filter((outcome) => outcome.ok);

  if (succeeded.length === 0) {
    throw new Error(
      `搜索失败：${outcomes
        .map((outcome) => `「${outcome.query}」${outcome.error ?? "未知错误"}`)
        .join("；")}`,
    );
  }

  recordSearchUrls(succeeded.flatMap((outcome) => outcome.urls));

  if (queries.length === 1) {
    return succeeded[0].text ?? "没有搜索到相关结果。";
  }

  const blocks = outcomes.map((outcome) =>
    outcome.ok
      ? `【查询：${outcome.query}】\n${outcome.text ?? "没有搜索到相关结果。"}`
      : `【查询：${outcome.query}】\n搜索失败：${outcome.error ?? "未知错误"}`,
  );

  return `【并发搜索】共 ${queries.length} 个查询，成功 ${succeeded.length} 个\n\n${blocks.join("\n\n")}`;
}
