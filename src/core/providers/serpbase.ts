/**
 * SerpBase: Google web results over a credit-based API. https://serpbase.dev/docs/google_web_search
 * POST /google/search with the key in the X-API-Key header; HTTP 200 can still carry a business
 * status (1001 bad key, 1020 no credits) and then there is no `organic` array at all, so the
 * envelope's `status` is checked before reading results.
 */
import { ProviderError } from '../errors.ts';
import { cleanText, fetchJson, googleTbs, jsonHeaders, str, toIsoDate, withSiteFilter } from '../http.ts';
import type {
  ProviderContext,
  ProviderErrorCode,
  ProviderSearchParams,
  SearchProvider,
  SearchResult,
} from '../types.ts';

export interface SerpBaseOptions {
  apiKey: string;
  gl?: string;
  hl?: string;
  baseUrl?: string;
}

const name = 'serpbase';

/** Business status codes from https://serpbase.dev/docs/responses-and-errors */
const apiStatusCodes: Record<number, ProviderErrorCode> = {
  1000: 'bad_request',
  1001: 'auth',
  1003: 'auth',
  1020: 'rate_limit',
  1029: 'rate_limit',
  1500: 'upstream',
  1502: 'upstream',
  1503: 'upstream',
  1504: 'upstream',
};

interface OrganicItem {
  title?: unknown;
  link?: unknown;
  url?: unknown;
  display_url?: unknown;
  display_link?: unknown;
  snippet?: unknown;
  date?: unknown;
  published_at?: unknown;
}

interface Envelope {
  status?: unknown;
  error?: unknown;
  request_id?: unknown;
  organic?: unknown;
}

/** link/url are often https://www.google.com/goto?url=<opaque> on live replies; those are not destinations */
function isGoogleRedirect(u: URL): boolean {
  return /^(www\.)?google\.[a-z.]+$/i.test(u.hostname) && /^\/(url|goto)/i.test(u.pathname);
}

function directUrl(value: unknown): string | undefined {
  const s = str(value).trim();
  if (!s) return undefined;
  try {
    const u = new URL(s);
    if (!/^https?:$/.test(u.protocol)) return undefined;
    return isGoogleRedirect(u) ? undefined : s;
  } catch {
    return undefined;
  }
}

/**
 * Where the site survives when link is a Google redirect: display_url / display_link are either
 * a host with an optional path ("www.reddit.com/r/rust"), an origin ("https://openseo.so") or a
 * breadcrumb ("https://github.com › towfiqi › serpbear"). Breadcrumb crumbs are not reliable path
 * segments — live replies truncate them ("… › top-10-free-rank-tracker-to...", "… › ... › …") and
 * sometimes put a label there instead of a path — so only the leading origin is kept. The free
 * /google/resolve endpoint unwraps the real URL, but it is a second call (~18 s for 9 links in
 * one test) and paces its free budget, too slow to sit inside a fallback provider.
 */
function displayUrl(value: unknown): string | undefined {
  const s = str(value).trim();
  if (!s) return undefined;
  const head = s.split('›')[0].trim();
  if (!head) return undefined;
  const built = /^https?:\/\//i.test(head) ? head : `https://${head}`;
  try {
    const u = new URL(built);
    if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.') || /\s/.test(u.hostname)) return undefined;
    return built;
  } catch {
    return undefined;
  }
}

/** tbs: qdr:h|d|w|m|y for recency, cdr:1,cd_min:M/D/YYYY,cd_max:M/D/YYYY for a date range */
function tbsFor(recency?: ProviderSearchParams['recency'], after?: string, before?: string): string | undefined {
  const qdr = googleTbs(recency);
  if (qdr) return qdr;
  const min = mdY(after);
  const max = mdY(before);
  if (!min && !max) return undefined;
  return ['cdr:1', min ? `cd_min:${min}` : '', max ? `cd_max:${max}` : ''].filter(Boolean).join(',');
}

function mdY(iso: string | undefined): string | undefined {
  const m = iso?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return undefined;
  return `${Number(m[2])}/${Number(m[3])}/${m[1]}`;
}

function toResult(item: OrganicItem): SearchResult | undefined {
  const url = directUrl(item.link) ?? directUrl(item.url) ?? displayUrl(item.display_url) ?? displayUrl(item.display_link);
  if (!url) return undefined;
  const title = cleanText(item.title);
  if (!title) return undefined;
  const result: SearchResult = { title, url, snippet: cleanText(item.snippet) };
  const date = toIsoDate(item.date ?? item.published_at);
  if (date) result.date = date;
  return result;
}

export function createSerpBase(opts: SerpBaseOptions): SearchProvider {
  const base = (opts.baseUrl ?? 'https://api.serpbase.dev').replace(/\/+$/, '');

  return {
    name,
    async search(p: ProviderSearchParams, ctx: ProviderContext) {
      const payload: Record<string, string> = { q: withSiteFilter(p.query, p.domains) };
      const gl = p.country?.toLowerCase() ?? opts.gl?.toLowerCase();
      const hl = p.languages?.[0]?.toLowerCase() ?? opts.hl;
      if (gl) payload.gl = gl;
      if (hl) payload.hl = hl;
      const tbs = tbsFor(p.recency, p.afterDate, p.beforeDate);
      if (tbs) payload.tbs = tbs;
      // `num` is ignored by the API (documented); one call returns the first page of organic rows
      const data = await fetchJson<Envelope>(ctx, name, `${base}/google/search`, {
        method: 'POST',
        headers: jsonHeaders({ 'X-API-Key': opts.apiKey }),
        body: JSON.stringify(payload),
      });

      const requestId = str(data.request_id);
      const suffix = requestId ? ` (request_id ${requestId})` : '';
      const status = typeof data.status === 'number' ? data.status : undefined;
      if (status !== 0) {
        const code = (status !== undefined ? apiStatusCodes[status] : undefined) ?? 'upstream';
        const detail = str(data.error) || 'request failed';
        throw new ProviderError(name, code, `serpbase: status ${status ?? 'missing'} ${detail}${suffix}`);
      }
      if (!Array.isArray(data.organic)) {
        throw new ProviderError(name, 'upstream', `serpbase: response has no organic array${suffix}`);
      }

      const out: SearchResult[] = [];
      for (const row of data.organic) {
        if (!row || typeof row !== 'object') continue;
        const result = toResult(row as OrganicItem);
        if (result) out.push(result);
        if (out.length >= p.maxResults) break;
      }
      return out;
    },
  };
}
