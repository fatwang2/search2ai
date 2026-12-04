import { describe, expect, it, vi } from 'vitest';
import { configFromEnv, createGateway } from '../src/core/index.ts';
import { json, mockFetch } from './helpers.ts';

const output = { results: [{ title: 'A', link: 'https://a.com', snippet: 's', position: 1 }] };
const results = [{ title: 'A', url: 'https://a.com', snippet: 's' }];

describe('monid', () => {
  it('maps Google results and sends the search options with only a Monid key', async () => {
    const { fetch, calls } = mockFetch(() => json({ status: 'COMPLETED', output }));
    const gateway = createGateway({ ...configFromEnv({ MONID_API_KEY: 'mk' }), fetch });

    const result = await gateway.search({
      query: 'hono workers',
      max_results: 30,
      search_domain_filter: ['a.com'],
      country: 'US',
      search_language_filter: ['en'],
    });
    expect(result).toMatchObject({ provider: 'monid', results });
    expect(calls).toHaveLength(1);
    expect(calls[0].url.href).toBe('https://api.monid.ai/v1/run');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].headers.authorization).toBe('Bearer mk');
    expect(calls[0].body).toEqual({
      provider: 'api.strale.io',
      endpoint: '/x402/google-search',
      input: { queryParams: { query: 'hono workers site:a.com', country: 'US', language: 'en', num_results: 20 } },
    });
  });

  it('sends a separate run for each query in a batch', async () => {
    const { fetch, calls } = mockFetch(() => json({ status: 'COMPLETED', output }));
    const gateway = createGateway({ ...configFromEnv({ MONID_API_KEY: 'mk' }), fetch });

    await gateway.search({ query: ['hono', 'workers'] });
    expect(calls.map((call) => call.body)).toEqual(['hono', 'workers'].map((query) => ({
      provider: 'api.strale.io',
      endpoint: '/x402/google-search',
      input: { queryParams: { query, num_results: 10 } },
    })));
  });

  it('keeps the configured default provider when the Monid key is absent', async () => {
    const { fetch, calls } = mockFetch(() => json({ organic: output.results }));
    const gateway = createGateway({ ...configFromEnv({ SERPER_KEY: 'sk' }), fetch });

    expect(await gateway.search({ query: 'hono workers' })).toMatchObject({ provider: 'serper', results });
    expect(calls.map((call) => call.url.href)).toEqual(['https://google.serper.dev/search']);
  });

  it('uses the existing HTTP error classification for vendor failures', async () => {
    const { fetch } = mockFetch(() => json({
      status: 'COMPLETED',
      providerResponse: { httpStatus: 429, error: 'slow down' },
    }));
    const gateway = createGateway({ ...configFromEnv({ MONID_API_KEY: 'mk' }), fetch });

    await expect(gateway.search({ query: 'hono workers' })).rejects.toMatchObject({
      warnings: [{ provider: 'monid', status: 429, code: 'rate_limit', message: 'monid: HTTP 429 slow down' }],
    });
  });

  it('polls the original run ID until completion', async () => {
    vi.useFakeTimers();
    try {
      const { fetch, calls } = mockFetch((url) => {
        if (url.pathname === '/v1/run') return json({ runId: 'test-run' }, 202);
        return json(calls.length === 2 ? { status: 'RUNNING' } : { status: 'COMPLETED', output });
      });
      const gateway = createGateway({ ...configFromEnv({ MONID_API_KEY: 'mk' }), fetch });

      const search = gateway.search({ query: 'hono workers' });
      await vi.advanceTimersByTimeAsync(4000);
      expect(await search).toMatchObject({ provider: 'monid', results });
      expect(calls.map((call) => call.url.pathname)).toEqual(['/v1/run', '/v1/runs/test-run', '/v1/runs/test-run']);
      expect(calls[1].init.signal).toBe(calls[0].init.signal);
    } finally {
      vi.useRealTimers();
    }
  });
});
