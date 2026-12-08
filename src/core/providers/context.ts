/** Context.dev web search with query-relevant Highlights. https://docs.context.dev/api-reference/web-scraping/search */
import { z } from 'zod';
import { codeFromStatus, ProviderError } from '../errors.ts';
import { jsonHeaders } from '../http.ts';
import type { SearchProvider } from '../types.ts';

export interface ContextOptions {
  apiKey: string;
}

const name = 'context';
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

export function createContext(opts: ContextOptions): SearchProvider {
  return {
    name,
    async search(p, ctx) {
      if (p.country || p.languages?.length || p.domains?.length || p.recency || p.afterDate || p.beforeDate) {
        throw new ProviderError(name, 'unsupported', 'context: strict search filters require another configured provider');
      }
      if (typeof p.query !== 'string' || !p.query.trim() || Array.from(p.query).length > 500 || /[\uD800-\uDFFF]/u.test(p.query)) {
        throw new ProviderError(name, 'bad_request', 'context: query must contain 1 to 500 Unicode characters');
      }
      if (typeof opts.apiKey !== 'string' || !opts.apiKey || /[^!-~]/.test(opts.apiKey) || opts.apiKey.startsWith('<') || /^YOUR_/i.test(opts.apiKey)) {
        throw new ProviderError(name, 'auth', 'context: set a valid CONTEXT_DEV_API_KEY');
      }
      let response: Response;
      try {
        response = await ctx.fetch('https://api.context.dev/v1/web/search', {
          method: 'POST',
          headers: jsonHeaders({ Authorization: `Bearer ${opts.apiKey}` }),
          body: JSON.stringify({ query: p.query, numResults: p.maxResults, highlightsOptions: { enabled: true } }),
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
      return parsed.data.results.slice(0, p.maxResults).map((item) => {
        const passages = item.highlights?.code === 'SUCCESS' ? item.highlights.highlights?.filter((passage) => passage.trim()) ?? [] : [];
        const snippet = passages.length ? passages.join('\n') : item.description ? `Description (Highlights unavailable): ${item.description}` : 'Highlights unavailable';
        return { title: item.title, url: item.url, snippet: Array.from(snippet).slice(0, 1000).join('') };
      });
    },
  };
}
