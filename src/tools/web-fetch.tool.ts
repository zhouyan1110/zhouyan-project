import "../core/env.js";

import { existsSync } from "node:fs";

import { tavily } from "@tavily/core";
import axios from "axios";
import * as cheerio from "cheerio";
import type { CheerioAPI } from "cheerio";
import { chromium } from "playwright";
import type { Browser, Response as PlaywrightResponse } from "playwright";

import { getRecentSearchUrls } from "./search-cache.js";

const DIRECT_TIMEOUT_MS = 10_000;
const TAVILY_TIMEOUT_SECONDS = 15;
const TAVILY_RETRIES = 1;
const RENDER_TIMEOUT_MS = 12_000;
const RENDER_IDLE_TIMEOUT_MS = 4_000;
const RENDER_SETTLE_MS = 800;
const RENDER_READ_TIMEOUT_MS = 4_000;
const RENDER_CLOSE_TIMEOUT_MS = 2_000;
const API_SETTLE_TIMEOUT_MS = 2_500;
/** 单个 URL 的正文上限；批量抓取时为控制整体体积会使用更小的 BATCH_BODY_LENGTH。 */
const MAX_BODY_LENGTH = 10_000;
const BATCH_BODY_LENGTH = 3_500;
const MAX_LINKS = 15;
const MAX_BATCH_LINKS = 6;
/** 一次 web_fetch 最多并发抓取的 URL 数。 */
const MAX_BATCH_URLS = 4;
const BATCH_CONCURRENCY = 3;
/** 显式 URL 全部失败时，自动从最近一次 web_search 结果中续抓的候选数。 */
const MAX_FAILOVER_URLS = 3;
/** 记住最近请求过的 URL，自动续抓时跳过，避免把失败地址再喂一遍。 */
const MAX_REMEMBERED_URLS = 50;
const requestedUrls = new Set<string>();

function rememberRequestedUrls(urls: readonly URL[]): void {
  for (const url of urls) {
    requestedUrls.add(url.toString());
  }

  while (requestedUrls.size > MAX_REMEMBERED_URLS) {
    const oldest = requestedUrls.values().next().value;

    if (oldest === undefined) {
      break;
    }

    requestedUrls.delete(oldest);
  }
}
const MAX_COUNT_HINTS = 5;
const MAX_API_SAMPLES = 3;
const MAX_API_SNIPPET_LENGTH = 800;
const MAX_API_BODY_LENGTH = 512 * 1024;
const MAX_CAPTURED_RESPONSES = 40;
const NETWORK_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 500;
const MIN_STRUCTURED_TEXT_LENGTH = 120;
const LINK_TEXT_MAX_LENGTH = 40;
const PLACEHOLDER_TAVILY_KEY = "你的key";

/** 抓取结果的分区标记，agent-loop 也依赖这些常量解析展示摘要。 */
export const BODY_SECTION_HEADER = "【网页正文】";
export const COUNT_HINT_SECTION_HEADER = "【统计线索】";
export const LINK_SECTION_HEADER = "【超链接列表】";
export const API_SECTION_HEADER = "【数据接口】";
export const BODY_TRUNCATED_SUFFIX = "（正文过长，已截断）";

const EMPTY_BODY_HINT =
  "（未提取到正文，请参考下方超链接列表或数据接口继续抓取。）";

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
};

const NOISE_SELECTORS =
  "script, style, noscript, iframe, svg, canvas, form, nav, header, footer, aside";

/** 用于给链接打分的容器选择器（注意：提取链接时不能先删除 nav/header）。 */
const CONTAINER_SELECTOR =
  "main, article, [role='main'], nav, header, footer, aside, " +
  "[class*='nav'], [id*='nav'], [class*='menu'], [id*='menu'], " +
  "[class*='header'], [id*='header'], " +
  ".content, .main-content, .article, .list, .column, .primary";

const NAV_CONTAINER_SELECTOR =
  "nav, header, [class*='nav'], [id*='nav'], [class*='menu'], [id*='menu'], [class*='header'], [id*='header']";

/**
 * 影视 / 资讯站点常见的栏目入口文字。命中时大幅提权，
 * 确保「电影」「片库」「排行榜」这类真正能继续点击的入口排在前面。
 */
const NAVIGATION_KEYWORD =
  /^(电影|影片|电视剧|剧集|综艺|动漫|动画|纪录片|片库|影库|排行榜|榜单|排行|分类|筛选|全部|全部电影|全部影片|全部剧集|选电影|选剧集|最新|热播|更新|目录|列表|更多|专题|类型)$/;

/** 登录、注册、法务等与内容无关的链接文字，优先级最低。 */
const JUNK_LINK_TEXT =
  /^(首页|网站首页|返回首页|登录|注册|免费注册|忘记密码|关于我们|联系我们|联系方式|帮助中心|意见反馈|隐私政策|隐私声明|用户协议|版权声明|免责声明|广告服务|加入收藏|设为首页|手机版|客户端|app下载|下载app|english|english version|login|log in|sign in|sign up|register|about us|contact us|privacy policy|terms of use|terms|home)$/i;

const ASSET_URL_PATTERN =
  /\.(?:jpe?g|png|gif|webp|svg|ico|bmp|css|js|json|xml|rss|woff2?|ttf|eot|otf|mp4|mp3|avi|mov|wmv|flv|zip|rar|7z|tar|gz|exe|apk|dmg|iso)(?:[?#]|$)/i;

const TRACKING_URL_PATTERN =
  /beacon|analytics|track(?:ing)?|stats?|monitor|sentry|advert|\/ads?(?:\/|$)/i;

/** rating.count、comment.count 这类字段是评分 / 评论数，不是列表总数。 */
const NON_TOTAL_COUNT_PATH =
  /(?:rating|score|review|comment|like|view|share|reply|follow)/i;

/** JSON 接口里可能代表「总数 / 总页数」的字段名（统一去掉下划线和大小写后比较）。 */
const TOTAL_KEY_NAMES = new Set([
  "total",
  "totalcount",
  "totalnum",
  "totalelements",
  "totalrecords",
  "recordcount",
  "itemcount",
  "resultcount",
  "count",
  "pages",
  "pagecount",
  "totalpage",
  "totalpages",
]);

type PageKind = "html" | "markdown" | "json" | "text";

interface ApiSample {
  url: string;
  status: number;
  body: string;
  hints: string[];
  score: number;
}

interface PageContent {
  text: string;
  kind: PageKind;
  /** Playwright 渲染完成后 document.body.innerText 的内容。 */
  renderedText?: string;
  /** 渲染期间捕获的同站 JSON 接口（动态列表 / 总数通常在这里）。 */
  apiSamples?: ApiSample[];
  /** 页面需要 JS 渲染，但当前环境没有可用的 Chromium。 */
  renderSkipped?: boolean;
  /** 渲染过程中的异常提示（例如被重定向到别的站点）。 */
  renderNote?: string;
}

interface StaticResponse {
  data: string;
  contentType: string;
}

type StaticResult =
  | { ok: true; response: StaticResponse }
  | { ok: false; error: unknown };

interface RenderedPage {
  html: string;
  text: string;
  finalUrl: string;
  apiSamples: ApiSample[];
}

interface PageLink {
  text: string;
  url: string;
}

interface LinkCandidate extends PageLink {
  score: number;
  order: number;
}

function isWikipediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase();

  return (
    host === "wikipedia.org" ||
    host.endsWith(".wikipedia.org") ||
    host === "wikimedia.org" ||
    host.endsWith(".wikimedia.org")
  );
}

/** DEBUG=true 时输出各阶段耗时，便于排查抓取慢的问题。 */
function debugLog(message: string): void {
  if (process.env.DEBUG?.toLowerCase() === "true") {
    console.error(`[web_fetch] ${message}`);
  }
}

function describeNetworkError(error: unknown): string {
  if (axios.isAxiosError(error)) {
    if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
      return "连接超时";
    }

    if (error.code === "ENOTFOUND") {
      return "域名无法解析";
    }

    if (error.code === "ECONNREFUSED") {
      return "连接被拒绝";
    }

    if (error.response) {
      return `HTTP ${error.response.status}`;
    }

    return error.message;
  }

  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 给可能永久挂起的 Promise 加上硬性上限。
 * 无头浏览器遇到长连接广告、死循环脚本时，evaluate / close 都可能不返回。
 */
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
 * 判断错误是否值得重试：
 * - 超时、连接被重置、DNS 临时失败等网络波动适合重试；
 * - 域名不存在、连接被拒绝、4xx 属于确定性错误，重试没有意义。
 */
function isRetryableNetworkError(error: unknown): boolean {
  if (!axios.isAxiosError(error)) {
    return false;
  }

  if (!error.response) {
    return error.code !== "ENOTFOUND" && error.code !== "ECONNREFUSED";
  }

  const status = error.response.status;

  return status >= 500 || status === 408 || status === 429;
}

async function withRetry<T>(
  operation: () => Promise<T>,
  retries: number,
  shouldRetry: (error: unknown) => boolean = isRetryableNetworkError,
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;

      if (attempt >= retries || !shouldRetry(error)) {
        throw error;
      }

      await sleep(RETRY_BASE_DELAY_MS * (attempt + 1));
    }
  }

  throw lastError;
}

/**
 * 用 Tavily 的 Extract API 在服务端抓取并提取正文。
 * 当前网络无法直连 Wikipedia 等站点时，这是最稳定的兜底方案。
 * 未配置 TAVILY_API_KEY 或抓取失败时返回 null，由调用方继续处理。
 */
async function tryTavilyExtract(url: string): Promise<string | null> {
  const apiKey = process.env.TAVILY_API_KEY?.trim();

  if (!apiKey || apiKey === PLACEHOLDER_TAVILY_KEY) {
    return null;
  }

  try {
    const client = tavily({ apiKey });
    const response = await withRetry(
      () =>
        client.extract([url], {
          extractDepth: "basic",
          format: "markdown",
          timeout: TAVILY_TIMEOUT_SECONDS,
        }),
      TAVILY_RETRIES,
      () => true,
    );
    const content = response.results[0]?.rawContent?.trim();

    return content || null;
  } catch {
    return null;
  }
}

async function fetchStatic(url: string): Promise<StaticResponse> {
  // 超时 / 连接波动时最多重试 2 次，避免一次抖动就让整轮调查中断。
  const response = await withRetry(
    () =>
      axios.get<string>(url, {
        headers: {
          ...BROWSER_HEADERS,
          // 部分站点的数据接口会校验 Referer。
          Referer: `${new URL(url).origin}/`,
        },
        timeout: DIRECT_TIMEOUT_MS,
        responseType: "text",
        maxContentLength: 5 * 1024 * 1024,
        maxRedirects: 5,
      }),
    NETWORK_RETRIES,
  );

  return {
    data: response.data,
    contentType: String(response.headers["content-type"] ?? ""),
  };
}

async function tryFetchStatic(url: string): Promise<StaticResult> {
  try {
    return { ok: true, response: await fetchStatic(url) };
  } catch (error) {
    return { ok: false, error };
  }
}

function isHttpResponseError(error: unknown): boolean {
  return axios.isAxiosError(error) && Boolean(error.response);
}

function looksLikeJson(response: StaticResponse): boolean {
  if (response.contentType.toLowerCase().includes("json")) {
    return true;
  }

  const head = response.data.trimStart();

  return head.startsWith("{") || head.startsWith("[");
}

function isHtmlResponse(response: StaticResponse): boolean {
  const contentType = response.contentType.toLowerCase();

  if (contentType.includes("html") || contentType.includes("xhtml")) {
    return true;
  }

  return /<!doctype\s+html|<html[\s>]|<body[\s>]/i.test(
    response.data.slice(0, 2_000),
  );
}

/** 检查 Playwright 的 Chromium 是否已经下载。 */
function hasChromium(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

function launchBrowser(): Promise<Browser> {
  return chromium.launch({
    headless: true,
    timeout: 10_000,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
    ],
  });
}

/**
 * 用 Playwright 打开页面并执行 JavaScript，等待网络空闲后返回渲染后的 HTML。
 * 同时监听同站 JSON 请求，因为动态列表和总数往往来自这些接口。
 *
 * 批量抓取时传入 sharedBrowser 复用同一个浏览器实例，
 * 避免为每个 URL 各启动一次 Chromium（启动开销通常比页面本身还大）。
 */
async function tryRenderPage(
  target: URL,
  sharedBrowser?: Browser,
): Promise<RenderedPage | null> {
  const startedAt = Date.now();
  const ownsBrowser = !sharedBrowser;
  let browser: Browser | undefined = sharedBrowser;

  try {
    if (!browser) {
      browser = await launchBrowser();
      debugLog(`浏览器启动完成（${Date.now() - startedAt}ms）`);
    }


    const context = await browser.newContext({
      userAgent: BROWSER_HEADERS["User-Agent"],
      locale: "zh-CN",
      extraHTTPHeaders: {
        "Accept-Language": BROWSER_HEADERS["Accept-Language"],
      },
      viewport: { width: 1366, height: 900 },
    });
    const page = await context.newPage();
    const collector = createApiCollector(target);

    page.on("response", collector.handler);

    try {
      await page.goto(target.toString(), {
        waitUntil: "domcontentloaded",
        timeout: RENDER_TIMEOUT_MS,
      });
    } catch {
      // 超时或中途失败时，仍尝试读取已经渲染出来的部分内容。
    }
    debugLog(`主文档加载结束（${Date.now() - startedAt}ms）`);

    const idle = await page
      .waitForLoadState("networkidle", { timeout: RENDER_IDLE_TIMEOUT_MS })
      .then(
        () => true,
        () => false,
      );
    debugLog(
      `networkidle ${idle ? "已达成" : "超时"}（${Date.now() - startedAt}ms）`,
    );

    await sleep(RENDER_SETTLE_MS);

    // 长连接广告 / 流式响应会让 body 永远读不完，这里只等一小段时间。
    await withTimeout(
      Promise.allSettled([...collector.pending]),
      API_SETTLE_TIMEOUT_MS,
      "数据接口采集",
    ).catch((error: unknown) => {
      debugLog(error instanceof Error ? error.message : String(error));
    });

    const text = await withTimeout(
      page.evaluate(() => document.body?.innerText ?? ""),
      RENDER_READ_TIMEOUT_MS,
      "读取渲染正文",
    ).catch((error: unknown) => {
      debugLog(error instanceof Error ? error.message : String(error));
      return "";
    });
    const html = await withTimeout(
      page.content(),
      RENDER_READ_TIMEOUT_MS,
      "读取渲染 HTML",
    ).catch((error: unknown) => {
      debugLog(error instanceof Error ? error.message : String(error));
      return "";
    });
    const finalUrl = page.url();

    debugLog(
      `渲染读取完成（${Date.now() - startedAt}ms），最终地址：${finalUrl}，正文 ${text.length} 字`,
    );

    // 导航失败时 Chrome 会展示自己的错误页，不能当网页正文返回。
    if (/^chrome(?:-error)?:\/\//.test(finalUrl)) {
      return null;
    }

    if (!text.trim() && !html.trim()) {
      return null;
    }

    return {
      html,
      text,
      finalUrl,
      apiSamples: selectApiSamples(collector.samples),
    };
  } catch (error) {
    debugLog(
      `浏览器渲染失败（${Date.now() - startedAt}ms）：${error instanceof Error ? error.message : String(error)}`,
    );

    return null;
  } finally {
    if (ownsBrowser && browser) {
      await withTimeout(
        browser.close(),
        RENDER_CLOSE_TIMEOUT_MS,
        "关闭浏览器",
      ).catch((error: unknown) => {
        debugLog(error instanceof Error ? error.message : String(error));
      });
    }
  }
}

/** 判断两个主机是否属于同一站点（容忍 m. / www. / api. 等子域名差异）。 */
function baseDomain(hostname: string): string {
  const parts = hostname.toLowerCase().replace(/^www\./, "").split(".");

  if (parts.length <= 2) {
    return parts.join(".");
  }

  const lastTwo = parts.slice(-2).join(".");
  const cnSecondLevels = new Set([
    "com.cn",
    "net.cn",
    "org.cn",
    "gov.cn",
    "edu.cn",
    "ac.cn",
  ]);

  return cnSecondLevels.has(lastTwo)
    ? parts.slice(-3).join(".")
    : lastTwo;
}

function sameSite(a: string, b: string): boolean {
  return baseDomain(a) === baseDomain(b);
}

/**
 * 判断渲染后的最终地址是否仍属于目标站点。
 * 空地址（about:blank 等）一律视为不可信。
 */
function isSameSiteUrl(finalUrl: string, target: URL): boolean {
  try {
    const final = new URL(finalUrl);

    if (final.protocol !== "http:" && final.protocol !== "https:") {
      return false;
    }

    return sameSite(final.hostname, target.hostname);
  } catch {
    return false;
  }
}

function normalizeJsonKey(key: string): string {
  return key.toLowerCase().replace(/[_\-\s]/g, "");
}

/** 从 JSON 里递归查找 total / count / pages 一类的字段。 */
function collectJsonHints(
  value: unknown,
  path: string,
  depth: number,
  out: string[],
  budget: { nodes: number },
): void {
  if (budget.nodes <= 0 || depth > 5 || out.length >= 8) {
    return;
  }

  budget.nodes -= 1;

  if (Array.isArray(value)) {
    for (let index = 0; index < Math.min(value.length, 3); index += 1) {
      collectJsonHints(value[index], `${path}[]`, depth + 1, out, budget);
    }
    return;
  }

  if (typeof value !== "object" || value === null) {
    return;
  }

  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const normalized = normalizeJsonKey(key);
    const childPath = path ? `${path}.${key}` : key;

    if (TOTAL_KEY_NAMES.has(normalized)) {
      const isTotal = normalized.startsWith("total");
      const isPage = normalized.includes("page");
      // 只认浅层的 count：rating.count、items[].count 这类是单项评分/数量。
      const withinDepth = isTotal
        ? depth <= 4
        : isPage
          ? depth <= 3
          : depth <= 1;
      const isNoise = !isTotal && NON_TOTAL_COUNT_PATH.test(path);

      if (
        withinDepth &&
        !isNoise &&
        (typeof child === "number" ||
          (typeof child === "string" && /^\d+$/.test(child)))
      ) {
        out.push(`${childPath}=${child}`);
      }
    }

    collectJsonHints(child, childPath, depth + 1, out, budget);
  }
}

function extractJsonHints(body: string): string[] {
  try {
    const parsed: unknown = JSON.parse(body);
    const hints: string[] = [];

    collectJsonHints(parsed, "", 0, hints, { nodes: 600 });

    const unique = [...new Set(hints)];
    const hasTotal = unique.some((hint) => {
      const key = normalizeJsonKey(hintKeyOf(hint));

      return key.startsWith("total");
    });

    // 有明确的 total 时，丢掉普通 count，避免分页大小 / 单项计数干扰总数判断。
    const filtered = hasTotal
      ? unique.filter((hint) => {
          const key = normalizeJsonKey(hintKeyOf(hint));

          return key.startsWith("total") || key.includes("page");
        })
      : unique;

    return filtered.slice(0, 8);
  } catch {
    return [];
  }
}

function hintKeyOf(hint: string): string {
  const [path = ""] = hint.split("=");

  return path.split(".").pop() ?? path;
}

function countHintScore(hints: readonly string[]): number {
  let best = 0;

  for (const hint of hints) {
    const key = normalizeJsonKey(hintKeyOf(hint));

    if (key.startsWith("total")) {
      best = Math.max(best, 8);
    } else if (key.includes("page")) {
      best = Math.max(best, 5);
    } else if (key.endsWith("count")) {
      best = Math.max(best, 3);
    }
  }

  return best;
}

function scoreApiSample(
  url: string,
  status: number,
  body: string,
  hints: readonly string[],
): number {
  const lowerUrl = url.toLowerCase();
  let score = countHintScore(hints);

  if (TRACKING_URL_PATTERN.test(lowerUrl)) {
    return -1;
  }

  if (
    /(?:api|ajax|list|search|subject|movie|film|vod|video|query|load|channel)/.test(
      lowerUrl,
    )
  ) {
    score += 2;
  }

  if (/[?&](?:page|start|offset|limit|year|cat|type|keyword|q)=/.test(lowerUrl)) {
    score += 2;
  }

  if (status >= 200 && status < 300) {
    score += 1;
  }

  if (/^\s*[\[{]/.test(body)) {
    score += 1;
  }

  return score;
}

function selectApiSamples(samples: readonly ApiSample[]): ApiSample[] {
  const bestByUrl = new Map<string, ApiSample>();

  for (const sample of samples) {
    const existing = bestByUrl.get(sample.url);

    if (!existing || sample.score > existing.score) {
      bestByUrl.set(sample.url, sample);
    }
  }

  return [...bestByUrl.values()]
    .filter((sample) => sample.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_API_SAMPLES);
}

interface ApiCollector {
  samples: ApiSample[];
  pending: Set<Promise<void>>;
  handler: (response: PlaywrightResponse) => void;
}

function createApiCollector(baseUrl: URL): ApiCollector {
  const samples: ApiSample[] = [];
  const pending = new Set<Promise<void>>();

  const handler = (response: PlaywrightResponse): void => {
    const task = (async () => {
      try {
        const url = response.url();

        if (!/^https?:/i.test(url)) {
          return;
        }

        const responseUrl = new URL(url);

        if (!sameSite(responseUrl.hostname, baseUrl.hostname)) {
          return;
        }

        const contentType = response.headers()["content-type"] ?? "";

        if (!contentType.toLowerCase().includes("json")) {
          return;
        }

        const declaredLength = Number(
          response.headers()["content-length"] ?? "0",
        );

        if (
          declaredLength > MAX_API_BODY_LENGTH ||
          samples.length >= MAX_CAPTURED_RESPONSES
        ) {
          return;
        }

        const body = await response.text();

        if (!body || body.length > MAX_API_BODY_LENGTH) {
          return;
        }

        const hints = extractJsonHints(body);
        const score = scoreApiSample(url, response.status(), body, hints);

        if (score <= 0) {
          return;
        }

        samples.push({ url, status: response.status(), body, hints, score });
      } catch {
        // 页面跳转 / 浏览器关闭时读 body 会失败，忽略即可。
      }
    })();

    pending.add(task);
    void task.then(
      () => pending.delete(task),
      () => pending.delete(task),
    );
  };

  return { samples, pending, handler };
}

async function fetchPageContent(
  target: URL,
  sharedBrowser?: Browser,
): Promise<PageContent> {
  const url = target.toString();
  let tavilyAttempted = false;

  // 维基站点在部分网络下必然超时，直接优先走 Tavily，避免白等 15 秒。
  if (isWikipediaHost(target.hostname)) {
    tavilyAttempted = true;
    const extracted = await tryTavilyExtract(url);

    if (extracted) {
      return { text: extracted, kind: "markdown" };
    }
  }

  const staticStartedAt = Date.now();
  const staticResult = await tryFetchStatic(url);
  debugLog(
    `静态抓取${staticResult.ok ? "成功" : `失败（${describeNetworkError(staticResult.error)}）`}，耗时 ${Date.now() - staticStartedAt}ms`,
  );

  // JSON 接口直接返回，无需再启动浏览器。
  if (staticResult.ok && looksLikeJson(staticResult.response)) {
    return { text: staticResult.response.data, kind: "json" };
  }

  // 正常 HTML 或「静态请求被拦截（403/5xx）」时，尝试执行 JS 渲染。
  const shouldRender = staticResult.ok
    ? isHtmlResponse(staticResult.response)
    : isHttpResponseError(staticResult.error);
  const renderAvailable = shouldRender && hasChromium();
  const renderSkipped = shouldRender && !renderAvailable;
  let renderNote: string | undefined;

  if (renderAvailable) {
    const rendered = await tryRenderPage(target, sharedBrowser);

    if (rendered && rendered.text.trim()) {
      if (isSameSiteUrl(rendered.finalUrl, target)) {
        return {
          text: rendered.html,
          kind: "html",
          renderedText: rendered.text,
          apiSamples: rendered.apiSamples,
        };
      }

      // 站点可能识别无头浏览器并跳到广告页/搜索页，这种内容与目标无关，必须丢弃。
      renderNote = `无头浏览器被重定向到 ${rendered.finalUrl}，已改用静态抓取结果。`;
      debugLog(`丢弃跨站渲染结果：${rendered.finalUrl}`);
    } else {
      renderNote = "无头浏览器未能渲染出正文（可能超时或被站点拦截），已改用静态抓取结果。";
    }
  }

  if (staticResult.ok) {
    return {
      text: staticResult.response.data,
      kind: isHtmlResponse(staticResult.response) ? "html" : "text",
      renderSkipped,
      ...(renderNote ? { renderNote } : {}),
    };
  }

  const reason = describeNetworkError(staticResult.error);
  const tavilyStartedAt = Date.now();
  const extracted = tavilyAttempted ? null : await tryTavilyExtract(url);
  debugLog(
    `备用抓取服务${extracted ? "成功" : "失败/跳过"}，耗时 ${Date.now() - tavilyStartedAt}ms`,
  );

  if (extracted) {
    return {
      text: extracted,
      kind: "markdown",
      renderSkipped,
      ...(renderNote ? { renderNote } : {}),
    };
  }

  const failureNote = renderSkipped
    ? "；本机未安装 Chromium，无法执行 JavaScript 渲染（可运行 npm run setup:browser 安装）"
    : renderNote
      ? `；${renderNote}`
      : "";

  throw new Error(
    `网页抓取失败（${reason}，已自动重试 ${NETWORK_RETRIES} 次${failureNote}），备用抓取服务也未能获取正文。请改用其他来源，不要反复重试同一网址。`,
  );
}

function cleanLinkText(value: string): string {
  const text = value
    .replace(/\s+/g, " ")
    .replace(/^[»›«<>\s]+|[»›«<>\s]+$/g, "")
    .trim();

  return text.length > LINK_TEXT_MAX_LENGTH
    ? `${text.slice(0, LINK_TEXT_MAX_LENGTH)}…`
    : text;
}

function hasNavigationKeyword(text: string): boolean {
  return NAVIGATION_KEYWORD.test(text);
}

function isUsefulLinkText(text: string): boolean {
  if (!text || JUNK_LINK_TEXT.test(text)) {
    return false;
  }

  // 纯标点 / 符号（例如「»」「|」）不构成有效链接文字；纯数字可能是页码，保留。
  return !/^[\s\p{P}\p{S}]+$/u.test(text);
}

/**
 * 把页面上的链接解析为绝对地址，并过滤掉脚本、邮件、图片资源等无效目标。
 */
function resolveLinkUrl(href: string, baseUrl: URL): URL | null {
  const raw = href.trim();

  if (
    !raw ||
    raw.startsWith("#") ||
    /^(?:javascript|mailto|tel|data|blob):/i.test(raw)
  ) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(raw, baseUrl);
  } catch {
    return null;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }

  if (ASSET_URL_PATTERN.test(url.pathname)) {
    return null;
  }

  url.hash = "";

  return url;
}

function withoutHash(url: URL): string {
  const copy = new URL(url.toString());
  copy.hash = "";

  return copy.toString();
}

function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/^www\./, "");
}

function rankLinks(candidates: readonly LinkCandidate[]): PageLink[] {
  return [...candidates]
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, MAX_LINKS)
    .map(({ text, url }) => ({ text, url }));
}

/**
 * 从 HTML 中挑选最重要的链接。
 * 注意：必须在移除 nav/header 等噪声节点之前调用——网站导航（「电影」「片库」）
 * 往往正是 Agent 下一步要点击的入口。
 */
function collectHtmlLinks($: CheerioAPI, baseUrl: URL): PageLink[] {
  const candidates: LinkCandidate[] = [];
  const seenUrls = new Set<string>();
  const seenTexts = new Set<string>();
  const baseHref = withoutHash(baseUrl);
  const baseHost = hostOf(baseUrl);

  $("a[href]").each((index, element) => {
    const anchor = $(element);
    let text = cleanLinkText(anchor.text());

    if (!text) {
      // 纯图片链接用 alt / title 兜底。
      text = cleanLinkText(
        anchor.find("img[alt]").first().attr("alt") ??
          anchor.attr("title") ??
          "",
      );
    }

    if (!isUsefulLinkText(text)) {
      return;
    }

    const linkUrl = resolveLinkUrl(anchor.attr("href") ?? "", baseUrl);

    if (!linkUrl) {
      return;
    }

    const href = linkUrl.toString();

    if (href === baseHref || seenUrls.has(href)) {
      return;
    }

    // 同一段链接文字只保留一次（DOM 顺序中最靠前的那条），
    // 避免「阅读全文」「下一页」这类重复文字占满链接列表。
    const textKey = text.toLowerCase();

    if (seenTexts.has(textKey)) {
      return;
    }

    seenUrls.add(href);
    seenTexts.add(textKey);

    let score = text.length <= 16 ? 2 : 0;

    if (hasNavigationKeyword(text)) {
      score += 6;
    }

    // 命中导航 / 正文容器的链接更重要；页脚、侧栏适当降权。
    const container = anchor.closest(CONTAINER_SELECTOR);

    if (container.length > 0) {
      if (container.is("footer, aside")) {
        score -= 5;
      } else if (container.is(NAV_CONTAINER_SELECTOR)) {
        score += 3;
      } else {
        score += 4;
      }
    }

    if (hostOf(linkUrl) === baseHost) {
      score += 2;
    }

    candidates.push({ text, url: href, score, order: index });
  });

  return rankLinks(candidates);
}

/**
 * Tavily 返回的 Markdown 正文同样包含链接，用 Markdown 语法提取。
 */
function collectMarkdownLinks(markdown: string, baseUrl: URL): PageLink[] {
  const candidates: LinkCandidate[] = [];
  const seenUrls = new Set<string>();
  const seenTexts = new Set<string>();
  const baseHref = withoutHash(baseUrl);
  const baseHost = hostOf(baseUrl);
  const pattern =
    /\[([^\[\]\n]{1,80})\]\(\s*<?([^\s)>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g;

  let match: RegExpExecArray | null;

  while ((match = pattern.exec(markdown)) !== null) {
    // 跳过图片语法 ![alt](url)。
    if (match.index > 0 && markdown[match.index - 1] === "!") {
      continue;
    }

    const text = cleanLinkText(match[1]);

    if (!isUsefulLinkText(text)) {
      continue;
    }

    const linkUrl = resolveLinkUrl(match[2], baseUrl);

    if (!linkUrl) {
      continue;
    }

    const href = linkUrl.toString();

    if (href === baseHref || seenUrls.has(href)) {
      continue;
    }

    const textKey = text.toLowerCase();

    if (seenTexts.has(textKey)) {
      continue;
    }

    seenUrls.add(href);
    seenTexts.add(textKey);

    let score = text.length <= 16 ? 2 : 0;

    if (hasNavigationKeyword(text)) {
      score += 6;
    }

    if (hostOf(linkUrl) === baseHost) {
      score += 2;
    }

    candidates.push({ text, url: href, score, order: match.index });
  }

  return rankLinks(candidates);
}

function extractReadableText($: CheerioAPI): string {
  const seen = new Set<string>();
  const blocks = $(
    "h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, td, th, dd, dt, figcaption",
  )
    .map((_index, element) => $(element).text().replace(/\s+/g, " ").trim())
    .get()
    .filter((line) => {
      if (line.length === 0 || seen.has(line)) {
        return false;
      }

      seen.add(line);
      return true;
    });

  const joined = blocks.join("\n");

  if (joined.length >= MIN_STRUCTURED_TEXT_LENGTH) {
    return joined;
  }

  // 有些页面把「共 1234 部」这类关键数字放在没有语义标签的 div 里，
  // 结构化提取内容过少时退回整页文本，避免漏掉数量信息。
  const fallback = $("body").text().replace(/\s+/g, " ").trim();

  return fallback.length > joined.length ? fallback : joined;
}

function parseHtmlPage(
  html: string,
  baseUrl: URL,
): { text: string; links: PageLink[] } {
  const $ = cheerio.load(html);
  // 先提取链接，再删除导航等噪声节点用于正文提取。
  const links = collectHtmlLinks($, baseUrl);
  $(NOISE_SELECTORS).remove();

  return { text: extractReadableText($), links };
}

function normalizeText(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeMarkdown(text: string): string {
  return normalizeText(
    text
      // 图片和链接的 URL 已经进入链接列表，正文里只保留可见文字，避免重复占篇幅。
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\[\]]+)\]\([^)]*\)/g, "$1"),
  );
}

function formatJsonText(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/**
 * 从页面文本中提取「共 1234 部」「1 / 62 页」这类数量线索。
 * 即使正文因过长被截断，这些线索也会单独保留在【统计线索】里。
 */
function collectCountHints(text: string): string[] {
  const hints: string[] = [];
  const seen = new Set<string>();

  const add = (raw: string): void => {
    const hint = raw.replace(/\s+/g, " ").trim();

    if (!hint || hint.length > 80 || seen.has(hint)) {
      return;
    }

    seen.add(hint);
    hints.push(hint);
  };

  const chinesePattern =
    /(?:共|总计|合计|总数|收录|找到|约有|共计)[^\n。；]{0,16}?[\d][\d,，]*(?:\.\d+)?\s*(?:部|条|个|页|集|篇|项|款|张|段|名)/g;

  for (const match of text.matchAll(chinesePattern)) {
    add(match[0]);

    if (hints.length >= MAX_COUNT_HINTS) {
      return hints;
    }
  }

  const titledCountPattern =
    /(?:影片|电影|视频|条目|结果|作品|资源)\s*(?:数量|总数)\s*[:：]?\s*[\d][\d,，]*/g;

  for (const match of text.matchAll(titledCountPattern)) {
    add(match[0]);

    if (hints.length >= MAX_COUNT_HINTS) {
      return hints;
    }
  }

  const unitCountPattern =
    /[\d][\d,，]*\s*(?:部|条|个)\s*(?:影片|电影|视频|结果|作品|资源|条目)/g;

  for (const match of text.matchAll(unitCountPattern)) {
    add(match[0]);

    if (hints.length >= MAX_COUNT_HINTS) {
      return hints;
    }
  }

  const pagePattern = /(?:^|\n)\s*(?:第\s*)?\d+\s*\/\s*\d+\s*页?\s*(?=\n|$)/g;

  for (const match of text.matchAll(pagePattern)) {
    add(match[0]);

    if (hints.length >= MAX_COUNT_HINTS) {
      return hints;
    }
  }

  const englishPattern =
    /\b\d[\d,]*\s*(?:-|–|~|to)\s*\d[\d,]*\s+of\s+\d[\d,]*\b/i;
  const englishMatch = englishPattern.exec(text);

  if (englishMatch) {
    add(englishMatch[0]);
  }

  return hints.slice(0, MAX_COUNT_HINTS);
}

function formatCountHints(hints: readonly string[]): string {
  return `${COUNT_HINT_SECTION_HEADER}（页面中出现的数量 / 分页信息，可作为总数依据）\n${hints
    .map((hint) => `- ${hint}`)
    .join("\n")}`;
}

function formatLinkList(links: readonly PageLink[]): string {
  if (links.length === 0) {
    return `${LINK_SECTION_HEADER}\n（本页未提取到可用的 http/https 超链接。）`;
  }

  const lines = links.map(
    (link, index) => `${index + 1}. ${link.text} — ${link.url}`,
  );

  return `${LINK_SECTION_HEADER}（共 ${links.length} 个，可直接作为 web_fetch 的输入）\n${lines.join("\n")}`;
}

function formatApiSamples(samples: readonly ApiSample[]): string {
  const blocks = samples.map((sample, index) => {
    const hintLine =
      sample.hints.length > 0
        ? `关键数字：${sample.hints.slice(0, 6).join("，")}`
        : "关键数字：（未发现 total / count 字段，可继续查看 JSON 片段）";
    const snippet =
      sample.body.length > MAX_API_SNIPPET_LENGTH
        ? `${sample.body.slice(0, MAX_API_SNIPPET_LENGTH)}…`
        : sample.body;

    return `${index + 1}. ${sample.url}\n   ${hintLine}\n   JSON 片段：${snippet.replace(/\s+/g, " ").trim()}`;
  });

  return `${API_SECTION_HEADER}（页面通过 JavaScript 请求的数据接口，可直接用 web_fetch 抓取；URL 中的 year / page / limit 等参数可按需修改）\n${blocks.join("\n\n")}`;
}

/**
 * 兼容模型把入参写成 {"url": "..."} 的情况。
 * 正常调用应直接传 URL 字符串，这里只做兜底。
 */
function normalizeFetchInput(input: string): string {
  let value = input.trim();

  if (value.startsWith("`") && value.endsWith("`") && value.length > 2) {
    value = value.slice(1, -1).trim();
  }

  if (!value.startsWith("{")) {
    return value;
  }

  try {
    const parsed: unknown = JSON.parse(value);

    if (typeof parsed === "object" && parsed !== null) {
      for (const key of ["url", "href", "link", "input"]) {
        const candidate = (parsed as Record<string, unknown>)[key];

        if (typeof candidate === "string" && candidate.trim()) {
          return candidate.trim();
        }
      }
    }
  } catch {
    // 不是合法 JSON，按原文本继续尝试解析 URL。
  }

  return value;
}

interface FetchOutcome {
  url: string;
  ok: boolean;
  result?: string;
  error?: string;
}

function shortenUrl(url: string): string {
  return url.length > 200 ? `${url.slice(0, 200)}…` : url;
}

/** JSON 入参兜底：从 ["url1","url2"] / {"urls":[...]} 之类的结构里收集 URL。 */
function collectUrlsFromJson(value: unknown, depth = 0): string[] {
  if (depth > 3) {
    return [];
  }

  if (typeof value === "string") {
    const text = value.trim();

    return /^https?:\/\//i.test(text) ? [text] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectUrlsFromJson(item, depth + 1));
  }

  if (typeof value === "object" && value !== null) {
    return Object.values(value as Record<string, unknown>).flatMap((child) =>
      collectUrlsFromJson(child, depth + 1),
    );
  }

  return [];
}

/** 去掉从 Markdown / 句子中粘过来的尾部标点，同时保留成对的括号。 */
function trimUrlTail(url: string): string {
  let value = url.replace(/[，。；、,;]+$/u, "").replace(/[.]+$/u, "");
  const opens = (value.match(/\(/g) ?? []).length;
  const closes = (value.match(/\)/g) ?? []).length;

  if (closes > opens) {
    value = value.slice(0, -1);
  }

  return value;
}

/**
 * 从工具入参里解析出 1..N 个 URL。
 * 支持单个 URL、换行 / 逗号 / 空白分隔的多个 URL，以及 JSON 数组。
 */
function extractFetchUrls(input: string): string[] {
  const normalized = normalizeFetchInput(input ?? "");

  if (!normalized) {
    return [];
  }

  if (normalized.startsWith("[") || normalized.startsWith("{")) {
    try {
      const fromJson = collectUrlsFromJson(JSON.parse(normalized));

      if (fromJson.length > 0) {
        return [...new Set(fromJson)];
      }
    } catch {
      // 不是合法 JSON，继续按纯文本解析。
    }
  }

  const matches = normalized.match(/https?:\/\/[^\s"'<>，。；、,;]+/gi) ?? [];

  if (matches.length > 0) {
    return [...new Set(matches.map(trimUrlTail).filter(Boolean))];
  }

  return [normalized];
}

function parseTargets(rawUrls: readonly string[]): {
  targets: URL[];
  errors: string[];
} {
  const targets: URL[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();

  for (const raw of rawUrls) {
    let target: URL;

    try {
      target = new URL(raw);
    } catch {
      errors.push(`「${shortenUrl(raw)}」不是合法的 URL`);
      continue;
    }

    if (target.protocol !== "http:" && target.protocol !== "https:") {
      errors.push(
        `「${shortenUrl(raw)}」只支持 http/https（收到 ${target.protocol}）`,
      );
      continue;
    }

    const key = target.toString();

    if (!seen.has(key)) {
      seen.add(key);
      targets.push(target);
    }
  }

  return { targets, errors };
}

/**
 * 正文选择：优先使用 Cheerio 结构化提取（已去掉 nav/footer 等噪声），
 * 只有结构化文本明显不足时，才用 Playwright 的 innerText 兜底。
 * 旧逻辑「谁长用谁」会把导航栏、侧栏当成正文，导致抓取结果看起来不对。
 */
function pickBodyText(structured: string, rendered: string): string {
  if (!structured.trim()) {
    return rendered;
  }

  if (!rendered.trim()) {
    return structured;
  }

  if (
    structured.length >= MIN_STRUCTURED_TEXT_LENGTH &&
    structured.length >= rendered.length * 0.2
  ) {
    return structured;
  }

  return rendered.length > structured.length ? rendered : structured;
}

/** 把单个页面的抓取结果格式化为 Observation 文本。 */
function buildPageSections(
  page: PageContent,
  target: URL,
  bodyLimit: number,
  linkLimit: number,
): string {
  let bodySource: string;
  let links: PageLink[] = [];
  let countHints: string[] = [];

  switch (page.kind) {
    case "markdown": {
      links = collectMarkdownLinks(page.text, target);
      bodySource = normalizeMarkdown(page.text);
      countHints = collectCountHints(page.text);
      break;
    }

    case "json": {
      bodySource = formatJsonText(page.text);
      countHints = extractJsonHints(page.text).slice(0, MAX_COUNT_HINTS);
      break;
    }

    case "text": {
      bodySource = normalizeText(page.text);
      countHints = collectCountHints(bodySource);
      break;
    }

    case "html": {
      const parsed = parseHtmlPage(page.text, target);
      const renderedText = normalizeText(page.renderedText ?? "");

      links = parsed.links;
      bodySource = pickBodyText(parsed.text, renderedText);
      countHints = collectCountHints(
        `${page.renderedText ?? ""}\n${parsed.text}`,
      );
      break;
    }
  }

  links = links.slice(0, linkLimit);

  if (!bodySource && links.length === 0 && !page.apiSamples?.length) {
    throw new Error("页面中没有提取到可读正文或可用超链接");
  }

  const bodyText = bodySource || EMPTY_BODY_HINT;
  const body =
    bodyText.length <= bodyLimit
      ? bodyText
      : `${bodyText.slice(0, bodyLimit)}\n\n${BODY_TRUNCATED_SUFFIX}`;

  const sections = [`${BODY_SECTION_HEADER}\n${body}`];

  if (countHints.length > 0) {
    sections.push(formatCountHints(countHints));
  }

  sections.push(formatLinkList(links));

  if (page.apiSamples && page.apiSamples.length > 0) {
    sections.push(formatApiSamples(page.apiSamples));
  }

  if (page.renderNote) {
    sections.push(`【渲染提示】${page.renderNote}`);
  }

  if (page.renderSkipped) {
    sections.push(
      "【渲染提示】页面需要 JavaScript 渲染，但当前环境未安装 Chromium，已退回静态抓取，列表和总数可能缺失。运行 `npm run setup:browser`（或 `npx playwright install chromium`）后重试。",
    );
  }

  return sections.join("\n\n");
}

async function fetchOne(
  target: URL,
  sharedBrowser: Browser | undefined,
  bodyLimit: number,
  linkLimit: number,
): Promise<FetchOutcome> {
  try {
    const page = await fetchPageContent(target, sharedBrowser);

    return {
      url: target.toString(),
      ok: true,
      result: buildPageSections(page, target, bodyLimit, linkLimit),
    };
  } catch (error) {
    return {
      url: target.toString(),
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 有并发上限的 map，保持返回顺序与输入一致。 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  execute: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (true) {
        const index = nextIndex;

        nextIndex += 1;

        if (index >= items.length) {
          return;
        }

        results[index] = await execute(items[index]);
      }
    },
  );

  await Promise.all(workers);

  return results;
}

/** 并发抓取多个 URL。批量时共用一个 Chromium，显著降低启动开销。 */
async function fetchTargets(
  targets: readonly URL[],
  bodyLimit: number,
  linkLimit: number,
): Promise<FetchOutcome[]> {
  let browser: Browser | undefined;

  if (targets.length > 1 && hasChromium()) {
    try {
      browser = await launchBrowser();
      debugLog(`批量渲染共用一个浏览器（${targets.length} 个 URL）`);
    } catch (error) {
      debugLog(
        `批量渲染浏览器启动失败：${error instanceof Error ? error.message : String(error)}`,
      );
      browser = undefined;
    }
  }

  try {
    return await mapWithConcurrency(targets, BATCH_CONCURRENCY, (target) =>
      fetchOne(target, browser, bodyLimit, linkLimit),
    );
  } finally {
    if (browser) {
      await withTimeout(
        browser.close(),
        RENDER_CLOSE_TIMEOUT_MS,
        "关闭浏览器",
      ).catch((error: unknown) => {
        debugLog(error instanceof Error ? error.message : String(error));
      });
    }
  }
}

/**
 * 先抓显式 URL；只要有失败，就从最近一次 web_search 的结果里
 * 自动续抓未被尝试过的候选，避免「抓不到一个就整轮停下」。
 */
async function fetchWithFailover(
  targets: readonly URL[],
  bodyLimit: number,
  linkLimit: number,
): Promise<FetchOutcome[]> {
  const explicit = await fetchTargets(targets, bodyLimit, linkLimit);

  if (explicit.every((outcome) => outcome.ok)) {
    return explicit;
  }

  const tried = new Set([
    ...requestedUrls,
    ...targets.map((target) => target.toString()),
  ]);
  const fallbacks: URL[] = [];

  for (const raw of getRecentSearchUrls(MAX_FAILOVER_URLS * 3)) {
    if (fallbacks.length >= MAX_FAILOVER_URLS) {
      break;
    }

    try {
      const url = new URL(raw);

      if (!tried.has(url.toString())) {
        fallbacks.push(url);
      }
    } catch {
      // 忽略缓存里的坏 URL。
    }
  }

  if (fallbacks.length === 0) {
    return explicit;
  }

  debugLog(`显式 URL 存在失败，自动续抓 ${fallbacks.length} 个搜索候选`);
  const extra = await fetchTargets(fallbacks, BATCH_BODY_LENGTH, MAX_BATCH_LINKS);

  return [...explicit, ...extra];
}

function formatBatchOutcome(
  outcomes: readonly FetchOutcome[],
  requested: readonly URL[],
  skipped: number,
  inputErrors: readonly string[],
): string {
  const successCount = outcomes.filter((outcome) => outcome.ok).length;
  const parts = [
    `【并发抓取结果】成功 ${successCount} / ${outcomes.length} 个页面（请求 ${requested.length} 个）`,
  ];

  if (inputErrors.length > 0) {
    parts.push(`输入提示：${inputErrors.join("；")}`);
  }

  if (skipped > 0) {
    parts.push(
      `单次最多抓取 ${MAX_BATCH_URLS} 个 URL，另有 ${skipped} 个未抓取；如有需要可再次调用 web_fetch。`,
    );
  }

  outcomes.forEach((outcome, index) => {
    const header = `==== [${index + 1}] ${outcome.url} ====`;

    parts.push(
      outcome.ok && outcome.result
        ? `${header}\n${outcome.result}`
        : `${header}\n抓取失败：${outcome.error ?? "未知错误"}`,
    );
  });

  return parts.join("\n\n");
}

/**
 * 抓取指定 URL（支持一次并发抓取多个），自动执行 JavaScript，返回：
 * 正文、数量线索、最重要的超链接，以及动态页面捕获到的 JSON 数据接口。
 *
 * 入参可以是单个 URL，也可以是换行 / 逗号分隔的多个 URL；
 * 多个 URL 会并发抓取，某个失败时会自动从最近的搜索结果续抓。
 */
export async function webFetchPage(input: string): Promise<string> {
  const rawUrls = extractFetchUrls(input);

  if (rawUrls.length === 0) {
    return "抓取失败：URL 为空。请提供完整的 http/https 链接。";
  }

  const { targets, errors } = parseTargets(rawUrls);

  if (targets.length === 0) {
    return `抓取失败：${errors.join("；")}。请提供完整的 http/https 链接。`;
  }

  const requested = targets.slice(0, MAX_BATCH_URLS);
  const skipped = targets.length - requested.length;
  const single = requested.length === 1 && errors.length === 0;

  rememberRequestedUrls(requested);

  const outcomes = await fetchWithFailover(
    requested,
    single ? MAX_BODY_LENGTH : BATCH_BODY_LENGTH,
    single ? MAX_LINKS : MAX_BATCH_LINKS,
  );
  const succeeded = outcomes.filter((outcome) => outcome.ok);

  if (succeeded.length === 0) {
    const details = [
      ...errors,
      ...outcomes
        .filter((outcome) => !outcome.ok)
        .map((outcome) => `${outcome.url}：${outcome.error ?? "未知错误"}`),
    ].join("；");

    throw new Error(
      `网页抓取失败（${details}）。已自动尝试 ${outcomes.length} 个 URL（含搜索结果候选），请改用其他来源，不要反复重试同一网址。`,
    );
  }

  if (single && outcomes.length === 1) {
    return outcomes[0].result ?? "";
  }

  return formatBatchOutcome(outcomes, requested, skipped, errors);
}
