/**
 * NestDaddy: independent web index and news collection. https://nestdaddy.com/serp-api
 * A single domain filter uses the Google-compatible endpoint (siteSearch, up to 10 results); several domains are
 * filtered from a larger result page.
 */
import { fetchJson, qs, str, toIsoDate } from '../http.ts';
import type { ProviderContext, ProviderSearchParams, RecencyFilter, SearchProvider, SearchResult } from '../types.ts';

export interface NestdaddyOptions {
  apiKey: string;
  gl?: string;
  hl?: string;
  baseUrl?: string;
}

interface WebItem {
  title?: string;
  url?: string;
  link?: string;
  snippet?: string;
  published_date?: string;
}

interface NewsItem {
  title?: string;
  url?: string;
  description?: string;
  published_timestamp?: string;
}

function days(recency?: RecencyFilter): number | undefined {
  if (!recency) return undefined;
  return { hour: 1, day: 1, week: 7, month: 30, year: 365 }[recency];
}

function inDomains(url: string, domains?: string[]): boolean {
  if (!domains?.length) return true;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return domains.some((d) => {
    const want = d.toLowerCase().replace(/^www\./, '');
    return host === want || host.endsWith(`.${want}`);
  });
}

function toResult(title: unknown, url: unknown, snippet: unknown, published?: string): SearchResult {
  const r: SearchResult = { title: str(title), url: str(url), snippet: str(snippet) };
  const date = toIsoDate(published);
  if (date) r.date = date;
  return r;
}

export function createNestdaddy(opts: NestdaddyOptions): SearchProvider {
  const name = 'nestdaddy';
  const base = (opts.baseUrl ?? 'https://nestdaddy.com').replace(/\/+$/, '');
  const init = { headers: { 'X-API-Key': opts.apiKey, Accept: 'application/json' } };

  return {
    name,
    async search(p: ProviderSearchParams, ctx: ProviderContext) {
      const country = p.country?.toUpperCase() ?? opts.gl?.toUpperCase();
      const single = p.domains?.length === 1 ? p.domains[0] : undefined;
      if (single) {
        const url = `${base}/customsearch/v1${qs({
          key: opts.apiKey,
          q: p.query,
          num: Math.min(p.maxResults, 10),
          gl: country?.toLowerCase(),
          siteSearch: single,
          siteSearchFilter: 'i',
        })}`;
        const data = await fetchJson<{ items?: WebItem[] }>(ctx, name, url);
        return (data.items ?? []).slice(0, p.maxResults).map((i) => toResult(i.title, i.link, i.snippet));
      }
      const url = `${base}/api/v1/search${qs({
        q: p.query,
        limit: p.domains?.length ? 50 : p.maxResults,
        country,
        language: p.languages?.[0] ?? opts.hl,
      })}`;
      const data = await fetchJson<{ results?: WebItem[] }>(ctx, name, url, init);
      return (data.results ?? [])
        .filter((i) => inDomains(str(i.url), p.domains))
        .slice(0, p.maxResults)
        .map((i) => toResult(i.title, i.url, i.snippet, i.published_date));
    },
    async news(p: ProviderSearchParams, ctx: ProviderContext) {
      const url = `${base}/api/v1/news/search${qs({
        q: p.query,
        limit: p.domains?.length ? 50 : p.maxResults,
        days: days(p.recency),
        country: p.country?.toUpperCase() ?? opts.gl?.toUpperCase(),
      })}`;
      const data = await fetchJson<{ results?: NewsItem[] }>(ctx, name, url, init);
      return (data.results ?? [])
        .filter((i) => inDomains(str(i.url), p.domains))
        .slice(0, p.maxResults)
        .map((i) => toResult(i.title, i.url, i.description, i.published_timestamp));
    },
  };
}
