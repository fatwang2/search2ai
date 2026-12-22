/**
 * TinyFish: TinySearch (GET https://api.search.tinyfish.ai) for search and news, TinyFetch (POST https://api.fetch.tinyfish.ai) for page text (markdown).
 * https://docs.tinyfish.ai/tinysearch/api/search · https://docs.tinyfish.ai/tinyfetch/api/fetch
 */
import { ProviderError } from '../errors.ts';
import { fetchJson, jsonHeaders, qs, str, toIsoDate } from '../http.ts';
import type { CrawlResult, ProviderContext, ProviderSearchParams, SearchProvider, SearchResult } from '../types.ts';

export interface TinyfishOptions {
  apiKey: string;
  gl?: string;
  hl?: string;
  searchBaseUrl?: string;
  fetchBaseUrl?: string;
}

interface TinyfishItem {
  title?: string;
  url?: string;
  snippet?: string;
  date?: string | null;
}

interface TinyfishPage {
  url?: string;
  final_url?: string | null;
  title?: string | null;
  text?: string;
}

interface TinyfishPageError {
  url?: string;
  error?: string;
}

/** query 与 include_domains 的长度上限 */
const MAX_QUERY_CHARS = 2000;
const MAX_DOMAINS_CHARS = 1000;
/** 低于默认 PROVIDER_TIMEOUT_MS(15s), 慢页面返回 timeout 错误而不是整次请求被中止 */
const PER_URL_TIMEOUT_MS = 12_000;
const RECENCY_MINUTES = { hour: 60, day: 1440, week: 10_080, month: 43_200, year: 525_600 } as const;
/** fetch 会把非法 header 值(含 key)原样写进错误信息, 所以先拒绝 */
const WELL_FORMED_KEY = /^[\x21-\x7e]+$/;

/** language / country 只接受两位字母代码; zh-CN 这类取前半段 */
function twoLetter(v: string | undefined): string | undefined {
  const s = v?.split(/[-_]/)[0];
  return s && /^[a-z]{2}$/i.test(s) ? s : undefined;
}

export function createTinyfish(opts: TinyfishOptions): SearchProvider {
  const name = 'tinyfish';
  const searchBase = (opts.searchBaseUrl ?? 'https://api.search.tinyfish.ai').replace(/\/+$/, '');
  const fetchBase = (opts.fetchBaseUrl ?? 'https://api.fetch.tinyfish.ai').replace(/\/+$/, '');
  const apiKey = opts.apiKey.trim();
  const headers = jsonHeaders({ 'X-API-Key': apiKey, 'X-TF-Client-Name': 'search2ai' });

  function checkKey(): void {
    if (!WELL_FORMED_KEY.test(apiKey)) throw new ProviderError(name, 'auth', 'tinyfish: API key is malformed');
  }

  async function run(domainType: 'web' | 'news', p: ProviderSearchParams, ctx: ProviderContext): Promise<SearchResult[]> {
    checkKey();
    const domains = p.domains?.join(',');
    // 超出上限的域名过滤交给其他 provider, 不悄悄截断
    if (domains && domains.length > MAX_DOMAINS_CHARS) {
      throw new ProviderError(name, 'unsupported', `tinyfish: domain filters are limited to ${MAX_DOMAINS_CHARS} characters`);
    }
    // recency_minutes 不能与日期范围同时使用, 显式日期范围优先
    const dated = Boolean(p.afterDate || p.beforeDate);
    const url = `${searchBase}/${qs({
      query: Array.from(p.query).slice(0, MAX_QUERY_CHARS).join(''),
      domain_type: domainType,
      location: twoLetter(p.country ?? opts.gl)?.toUpperCase(),
      language: twoLetter(p.languages?.[0] ?? opts.hl)?.toLowerCase(),
      include_domains: domains,
      after_date: p.afterDate,
      before_date: p.beforeDate,
      recency_minutes: !dated && p.recency ? RECENCY_MINUTES[p.recency] : undefined,
    })}`;
    const data = await fetchJson<{ results?: TinyfishItem[] }>(ctx, name, url, { headers, redirect: 'manual' });
    return (Array.isArray(data.results) ? data.results : [])
      .filter((i) => typeof i?.url === 'string' && /^https?:\/\//i.test(i.url))
      .slice(0, p.maxResults)
      .map((i) => {
        const r: SearchResult = { title: str(i.title), url: str(i.url), snippet: str(i.snippet) };
        const date = toIsoDate(i.date);
        if (date) r.date = date;
        return r;
      });
  }

  return {
    name,
    search: (p, ctx) => run('web', p, ctx),
    news: (p, ctx) => run('news', p, ctx),
    async crawl(url, ctx): Promise<CrawlResult> {
      checkKey();
      const data = await fetchJson<{ results?: TinyfishPage[]; errors?: TinyfishPageError[] }>(ctx, name, `${fetchBase}/`, {
        method: 'POST',
        headers,
        redirect: 'manual',
        body: JSON.stringify({ urls: [url], format: 'markdown', per_url_timeout_ms: PER_URL_TIMEOUT_MS }),
      });
      const page = Array.isArray(data.results) ? data.results[0] : undefined;
      // 单个 URL 读取失败时仍是 HTTP 200, 原因在 errors[]
      if (!page) {
        const reason = Array.isArray(data.errors) ? str(data.errors[0]?.error) : '';
        throw new ProviderError(name, reason === 'timeout' ? 'timeout' : 'upstream', `tinyfish: ${reason || 'page could not be fetched'}`);
      }
      if (!page.text) throw new ProviderError(name, 'empty', 'tinyfish: page has no readable text');
      return { url: str(page.final_url) || str(page.url) || url, title: page.title ? str(page.title) : undefined, content: str(page.text) };
    },
  };
}
