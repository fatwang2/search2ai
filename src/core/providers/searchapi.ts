/**
 * SearchApi: Google and Google News engines, GET /api/v1/search with a Bearer key. https://www.searchapi.io/docs/google
 * Many links are opaque https://www.google.com/goto?url=… redirects; they are kept as returned (they open the publisher page),
 * and while a domain filter is active they are checked against the `domain` field and dropped when it is missing.
 */
import { ProviderError } from '../errors.ts';
import { fetchJson, qs, str, toIsoDate, withSiteFilter } from '../http.ts';
import type { ProviderContext, ProviderSearchParams, RecencyFilter, SearchProvider, SearchResult } from '../types.ts';

export interface SearchapiOptions {
  apiKey: string;
  gl?: string;
  hl?: string;
  baseUrl?: string;
}

interface SearchapiItem {
  title?: string;
  link?: string;
  snippet?: string;
  domain?: string;
  date?: string;
  iso_date?: string;
}

interface SearchapiPage {
  organic_results?: SearchapiItem[];
  pagination?: { next?: string };
  error?: string;
}

/** Up to 10 results per page, at most 2 pages */
const PAGE_SIZE = 10;
const MAX_PAGES = 2;

const NO_RESULTS = "Google didn't return any results.";

/** Google hl values SearchApi accepts (https://www.searchapi.io/openapi/google.yaml); anything else fails the search */
const HL = new Set(
  'af ak sq am ar hy az eu be bem bn bh xx-bork bs br bg km ca chr ny zh-cn zh-tw co hr cs da nl xx-elmer en eo et ee fo tl fi fr fy gaa gl ka de el kl gn gu xx-hacker ht ha haw iw hi hu is ig id ia ga it ja jw kn kk rw rn xx-klingon kg ko kri ku ckb ky lo la lv ln lt loz lg ach mk mg my ms ml mt mv mi mr mfe mo mn sr-me ne pcm nso no nn oc or om ps fa xx-pirate pl pt pt-br pt-pt pa qu ro rm nyn ru gd sr sh st tn crs sn sd si sk sl so es es-419 su sw sv tg ta tt te th ti to lua tum tr tk tw ug uk ur uz vu vi cy wo xh yi yo zu'.split(' ')
);
const HL_ALIASES: Record<string, string> = { he: 'iw', zh: 'zh-cn', 'zh-hans': 'zh-cn', 'zh-hant': 'zh-tw', nb: 'no', jv: 'jw', fil: 'tl' };

/** ISO language (zh, en-GB, pt_BR, he) -> a listed hl (zh-cn, en, pt-br, iw); undefined when nothing matches */
export function searchapiHl(lang?: string): string | undefined {
  if (!lang) return undefined;
  const v = lang.trim().toLowerCase().replace(/_/g, '-');
  const base = v.split('-')[0];
  for (const c of [HL_ALIASES[v], v, HL_ALIASES[base], base]) if (c && HL.has(c)) return c;
  return undefined;
}

/** YYYY-MM-DD -> MM/DD/YYYY for time_period_min / time_period_max */
function usDate(d: string): string {
  const [y, m, day] = d.split('-');
  return `${m}/${day}/${y}`;
}

function timePeriod(recency?: RecencyFilter): string | undefined {
  if (!recency) return undefined;
  return { hour: 'last_hour', day: 'last_day', week: 'last_week', month: 'last_month', year: 'last_year' }[recency];
}

function isRedirect(url: URL): boolean {
  return /(^|\.)google\.[a-z.]+$/i.test(url.hostname) && url.pathname === '/goto';
}

function hostMatches(host: string, domains: string[]): boolean {
  const h = host.toLowerCase().replace(/^www\./, '');
  return domains.some((d) => {
    const want = d.toLowerCase().replace(/^www\./, '');
    return h === want || h.endsWith(`.${want}`);
  });
}

function map(items: SearchapiItem[], p: ProviderSearchParams): SearchResult[] {
  const out: SearchResult[] = [];
  for (const i of items) {
    let url: URL;
    try {
      url = new URL(str(i.link));
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    if (p.domains?.length) {
      // goto redirects carry the publisher host only in `domain`; without it the result cannot be checked
      const host = isRedirect(url) ? str(i.domain) : url.hostname;
      if (!host || !hostMatches(host, p.domains)) continue;
    }
    const r: SearchResult = { title: str(i.title), url: url.toString(), snippet: str(i.snippet) };
    const date = toIsoDate(i.iso_date) ?? toIsoDate(i.date);
    if (date) r.date = date;
    out.push(r);
    if (out.length >= p.maxResults) break;
  }
  return out;
}

export function createSearchapi(opts: SearchapiOptions): SearchProvider {
  const name = 'searchapi';
  const base = (opts.baseUrl ?? 'https://www.searchapi.io').replace(/\/+$/, '');
  const init = { headers: { Authorization: `Bearer ${opts.apiKey}`, Accept: 'application/json' } };

  async function run(engine: string, p: ProviderSearchParams, ctx: ProviderContext): Promise<SearchResult[]> {
    const range = p.afterDate || p.beforeDate;
    const want = Math.min(Math.ceil(p.maxResults / PAGE_SIZE) || 1, MAX_PAGES);
    const items: SearchapiItem[] = [];
    for (let page = 1; page <= want; page++) {
      const url = `${base}/api/v1/search${qs({
        engine,
        q: withSiteFilter(p.query, p.domains),
        gl: (p.country ?? opts.gl)?.toLowerCase(),
        hl: searchapiHl(p.languages?.[0] ?? opts.hl),
        time_period: range ? undefined : timePeriod(p.recency),
        time_period_min: p.afterDate ? usDate(p.afterDate) : undefined,
        time_period_max: p.beforeDate ? usDate(p.beforeDate) : undefined,
        page: page > 1 ? page : undefined,
      })}`;
      const data = await fetchJson<SearchapiPage>(ctx, name, url, init);
      // Zero results come back as HTTP 200 with this error (or with neither field); any other error is a failure
      if (data.error && data.error !== NO_RESULTS) throw new ProviderError(name, 'upstream', `${name}: ${data.error}`);
      items.push(...(data.organic_results ?? []));
      if (!data.organic_results?.length || !data.pagination?.next) break;
    }
    return map(items, p);
  }

  return {
    name,
    search: (p, ctx) => run('google', p, ctx),
    news: (p, ctx) => run('google_news', p, ctx),
  };
}
