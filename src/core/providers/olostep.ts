/**
 * Olostep: POST /v1/searches 网页搜索, POST /v1/scrapes 抓取正文(markdown)。
 * https://docs.olostep.com/features/search · https://docs.olostep.com/features/scrapes
 */
import { ProviderError } from '../errors.ts';
import { fetchJson, jsonHeaders, str } from '../http.ts';
import type { CrawlResult, ProviderContext, ProviderSearchParams, SearchProvider, SearchResult } from '../types.ts';

export interface OlostepOptions {
  apiKey: string;
  baseUrl?: string;
}

interface OlostepLink {
  url?: string;
  title?: string;
  description?: string | null;
}

interface OlostepScrape {
  result?: {
    markdown_content?: string | null;
    page_metadata?: { title?: string | null } | null;
  };
}

/** /v1/searches 的 limit 范围是 1-25 */
const MAX_LIMIT = 25;

export function createOlostep(opts: OlostepOptions): SearchProvider {
  const name = 'olostep';
  const base = (opts.baseUrl ?? 'https://api.olostep.com').replace(/\/+$/, '');
  const headers = jsonHeaders({ Authorization: `Bearer ${opts.apiKey}` });

  return {
    name,
    async search(p: ProviderSearchParams, ctx: ProviderContext): Promise<SearchResult[]> {
      const body: Record<string, unknown> = { query: p.query, limit: Math.min(p.maxResults, MAX_LIMIT) };
      if (p.domains?.length) body.include_domains = p.domains;
      const data = await fetchJson<{ result?: { links?: OlostepLink[] } }>(ctx, name, `${base}/v1/searches`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      return (data.result?.links ?? [])
        .filter((l) => l.url)
        .slice(0, p.maxResults)
        .map((l) => ({ title: str(l.title), url: str(l.url), snippet: str(l.description) }));
    },
    async crawl(url, ctx): Promise<CrawlResult> {
      const data = await fetchJson<OlostepScrape>(ctx, name, `${base}/v1/scrapes`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ url_to_scrape: url, formats: ['markdown'] }),
      });
      const content = str(data.result?.markdown_content);
      if (!content) throw new ProviderError(name, 'empty', 'olostep: page has no readable text');
      const title = str(data.result?.page_metadata?.title);
      return { url, title: title || undefined, content };
    },
  };
}
