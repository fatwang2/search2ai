/** Context.dev web search (POST /v1/web/search) with query-relevant Highlights. */
import { z } from 'zod';
import { codeFromStatus, ProviderError } from '../errors.ts';
import { jsonHeaders } from '../http.ts';
import type { SearchProvider } from '../types.ts';

export interface ContextOptions {
  apiKey: string;
  /**
   * Send a domain allowlist as top-level includeDomains on the web search request.
   * Off by default: domain filters stay unsupported and the request is unchanged.
   */
  domainFilters?: boolean;
}

const name = 'context';
const MAX_DOMAIN_FILTERS = 100;
const DOMAIN_CHARS = /^[A-Za-z0-9.-]+$/;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const statusGuidance: Record<number, string> = {
  401: 'check CONTEXT_DEV_API_KEY and account access',
  403: 'check CONTEXT_DEV_API_KEY and account permissions',
  402: 'Context API credits exhausted; check your account balance',
  429: 'rate limit exceeded; try again later',
};
const resultSchema = z.object({
  results: z.array(z.object({
    title: z.string(),
    url: z.url().refine((value) => {
      try {
        const url = new URL(value);
        return /^https?:\/\//i.test(value) && !/[\s\\\u0000-\u001f\u007f]/u.test(value) && !url.username && !url.password;
      } catch { return false; }
    }),
    description: z.string().nullish(),
    highlights: z.object({ code: z.string().min(1), highlights: z.array(z.string()).nullish() })
      .refine((value) => value.code !== 'SUCCESS' || Array.isArray(value.highlights)).nullish(),
  })),
  partial: z.literal(false).optional(),
});

/**
 * A bare ASCII hostname such as docs.python.org. The raw value is checked before lowercasing, so a
 * non-ASCII character cannot lowercase into an ASCII letter (for example the Kelvin sign into "k").
 */
function normalizeDomain(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 253 || !DOMAIN_CHARS.test(value)) return undefined;
  const domain = value.toLowerCase();
  const labels = domain.split('.');
  if (labels.length < 2 || !labels.every((label) => DOMAIN_LABEL.test(label))) return undefined;
  // A top-level label starts with a letter, which rejects IPv4 spellings such as 127.1 and 0x7f.0x1.
  if (!/^[a-z]/.test(labels[labels.length - 1])) return undefined;
  try {
    // The URL parser must return the same name; any reinterpretation is refused.
    if (new URL(`https://${domain}`).hostname !== domain) return undefined;
  } catch {
    return undefined;
  }
  return domain;
}

function allowedDomains(domains: string[]): string[] {
  if (domains.length > MAX_DOMAIN_FILTERS) {
    throw new ProviderError(name, 'bad_request', `context: at most ${MAX_DOMAIN_FILTERS} domain filters`);
  }
  const normalized: string[] = [];
  for (const value of domains) {
    const domain = normalizeDomain(value);
    if (!domain) {
      throw new ProviderError(name, 'bad_request', 'context: domain filters must be bare ASCII hostnames such as docs.python.org');
    }
    if (!normalized.includes(domain)) normalized.push(domain);
  }
  return normalized;
}

/** Subdomain handling is not documented by Context.dev, so results are also checked here; anything outside the allowlist is dropped. */
function withinAllowedDomains(url: string, domains: string[]): boolean {
  let host: string;
  try { host = new URL(url).hostname.replace(/\.$/, ''); } catch { return false; }
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export function createContext(opts: ContextOptions): SearchProvider {
  return {
    name,
    async search(p, ctx) {
      const domains = p.domains?.length ? p.domains : undefined;
      if (p.country || p.languages?.length || (domains && opts.domainFilters !== true) || p.recency || p.afterDate || p.beforeDate) {
        throw new ProviderError(name, 'unsupported', 'context: strict search filters require another configured provider');
      }
      if (typeof p.query !== 'string' || !p.query.trim() || Array.from(p.query).length > 500 || /[\uD800-\uDFFF]/u.test(p.query)) {
        throw new ProviderError(name, 'bad_request', 'context: query must contain 1 to 500 Unicode characters');
      }
      if (typeof opts.apiKey !== 'string' || !opts.apiKey || /[^!-~]/.test(opts.apiKey) || opts.apiKey.startsWith('<') || /^YOUR_/i.test(opts.apiKey)) {
        throw new ProviderError(name, 'auth', 'context: set a valid CONTEXT_DEV_API_KEY');
      }
      const allowlist = domains ? allowedDomains(domains) : undefined;
      let response: Response;
      try {
        response = await ctx.fetch('https://api.context.dev/v1/web/search', {
          method: 'POST',
          headers: jsonHeaders({ Authorization: `Bearer ${opts.apiKey}` }),
          body: JSON.stringify({
            query: p.query,
            numResults: p.maxResults,
            highlightsOptions: { enabled: true },
            ...(allowlist ? { includeDomains: allowlist } : {}),
          }),
          redirect: 'manual',
          signal: ctx.signal,
        });
      } catch {
        throw new ProviderError(name, ctx.signal.aborted ? 'timeout' : 'network', 'context: search request failed');
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        const guidance = statusGuidance[response.status];
        throw new ProviderError(name, codeFromStatus(response.status), `context: HTTP ${response.status}${guidance ? ` (${guidance})` : ''}`, response.status);
      }
      const reader = response.body?.getReader();
      if (!reader) throw new ProviderError(name, 'upstream', 'context: empty search response');
      let text = '';
      let bytes = 0;
      const decoder = new TextDecoder('utf-8', { fatal: true });
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 2 * 1024 * 1024) {
            await reader.cancel().catch(() => undefined);
            break;
          }
          text += decoder.decode(chunk.value, { stream: true });
        }
        text += decoder.decode();
      } catch {
        throw new ProviderError(name, ctx.signal.aborted ? 'timeout' : 'upstream', 'context: search response could not be read');
      } finally {
        reader.releaseLock();
      }
      if (bytes > 2 * 1024 * 1024) throw new ProviderError(name, 'upstream', 'context: search response exceeds 2 MiB');
      let data: unknown;
      try { data = JSON.parse(text); }
      catch { throw new ProviderError(name, 'upstream', 'context: invalid search response'); }
      const parsed = resultSchema.safeParse(data);
      if (!parsed.success) throw new ProviderError(name, 'upstream', 'context: invalid or partial search results');
      return parsed.data.results
        .filter((item) => !allowlist || withinAllowedDomains(item.url, allowlist))
        .slice(0, p.maxResults).map((item) => {
          const passages = item.highlights?.code === 'SUCCESS' ? item.highlights.highlights?.filter((passage) => passage.trim()) ?? [] : [];
          const snippet = passages.length ? passages.join('\n') : item.description ? `Description (Highlights unavailable): ${item.description}` : 'Highlights unavailable';
          return { title: item.title, url: item.url, snippet: Array.from(snippet).slice(0, 1000).join('') };
        });
    },
  };
}
