/**
 * Monid: Google 搜索通过 Strale。
 */
import { ProviderError, codeFromStatus, toProviderError } from '../errors.ts';
import { fetchJson, jsonHeaders, str, withSiteFilter } from '../http.ts';
import type { ProviderContext, ProviderSearchParams, SearchProvider } from '../types.ts';

export interface MonidOptions {
  apiKey: string;
  gl?: string;
  hl?: string;
}

interface MonidRun {
  runId?: string;
  status?: string;
  output?: { results?: { title?: string; link?: string; snippet?: string }[] };
  providerResponse?: { httpStatus: number; error?: unknown };
}

const base = 'https://api.monid.ai';
const terminal = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'STOPPED', 'BLOCKED']);
const maxResults = 20;

function waitForPoll(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, 2000);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createMonid(opts: MonidOptions): SearchProvider {
  const name = 'monid';
  const headers = jsonHeaders({ Authorization: `Bearer ${opts.apiKey}` });

  return {
    name,
    async search(p: ProviderSearchParams, ctx: ProviderContext) {
      let run = await fetchJson<MonidRun>(ctx, name, `${base}/v1/run`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          provider: 'api.strale.io',
          endpoint: '/x402/google-search',
          input: {
            queryParams: {
              query: withSiteFilter(p.query, p.domains),
              country: p.country ?? opts.gl,
              language: p.languages?.[0] ?? opts.hl,
              num_results: Math.min(p.maxResults, maxResults),
            },
          },
        }),
      });
      const runId = run.runId;
      if (runId && !run.output && !run.providerResponse) {
        const url = `${base}/v1/runs/${encodeURIComponent(runId)}`;
        for (let i = 0; i < 60 && !terminal.has(run.status ?? ''); i++) {
          await waitForPoll(ctx.signal).catch((error) => { throw toProviderError(name, error, ctx.signal); });
          run = await fetchJson<MonidRun>(ctx, name, url, { headers });
        }
        if (!terminal.has(run.status ?? '')) throw new ProviderError(name, 'timeout', `${name}: request timed out`);
      }
      if (run.status && run.status !== 'COMPLETED') {
        throw new ProviderError(name, run.status === 'TIMED_OUT' ? 'timeout' : 'upstream', `${name}: run ${run.status}`);
      }
      const vendor = run.providerResponse;
      if (vendor && vendor.httpStatus >= 400) {
        const detail = typeof vendor.error === 'string' ? vendor.error : JSON.stringify(vendor.error);
        const suffix = detail ? ` ${detail.replace(/\s+/g, ' ').slice(0, 200)}` : '';
        throw new ProviderError(name, codeFromStatus(vendor.httpStatus), `${name}: HTTP ${vendor.httpStatus}${suffix}`, vendor.httpStatus);
      }
      return (run.output?.results ?? []).slice(0, p.maxResults).map((i) => ({
        title: str(i.title), url: str(i.link), snippet: str(i.snippet),
      }));
    },
  };
}
