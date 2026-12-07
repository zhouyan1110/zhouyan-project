/**
 * 记录最近一次 web_search 返回的 URL，供 web_fetch 在抓取失败时自动续抓。
 *
 * 这里刻意只保存 URL、不保存摘要：web_fetch 只需要候选地址，
 * 缓存过大没有意义，也避免把搜索结果重复塞进上下文。
 */
const MAX_CACHED_URLS = 30;

let recentUrls: string[] = [];

/** 记录搜索结果的 URL（新的搜索会覆盖旧列表，保证候选与当前问题相关）。 */
export function recordSearchUrls(urls: readonly string[]): void {
  const unique = urls
    .map((url) => url.trim())
    .filter((url) => /^https?:\/\//i.test(url));

  recentUrls = [...new Set(unique)].slice(0, MAX_CACHED_URLS);
}

/** 取出最近搜索的候选 URL，按搜索结果顺序返回。 */
export function getRecentSearchUrls(limit: number): string[] {
  return recentUrls.slice(0, limit);
}
