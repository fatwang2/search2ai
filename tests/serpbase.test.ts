import { describe, expect, it } from 'vitest';
import { configFromEnv, createGateway } from '../src/core/index.ts';
import { json, mockFetch } from './helpers.ts';

const organic = [
  { position: 1, rank: 1, title: 'A', link: 'https://a.com/1', snippet: 's' },
  { position: 2, rank: 2, title: 'B', link: 'https://b.com/2', snippet: 't', date: 'Sep 17, 2026' },
];

describe('serpbase', () => {
  it('maps Google organic rows and sends the key in X-API-Key with gl/hl', async () => {
    const { fetch, calls } = mockFetch(() => json({ status: 0, credits_charged: 1, request_id: 'r-1', organic }));
    const gateway = createGateway({ ...configFromEnv({ SERPBASE_API_KEY: 'sb-key' }), fetch });

    const result = await gateway.search({
      query: 'hono workers',
      country: 'US',
      search_language_filter: ['en'],
      max_results: 10,
    });
    expect(result).toMatchObject({ provider: 'serpbase', results: [
      { title: 'A', url: 'https://a.com/1', snippet: 's' },
      { title: 'B', url: 'https://b.com/2', snippet: 't', date: '2026-09-17' },
    ] });
    expect(calls).toHaveLength(1);
    expect(calls[0].url.href).toBe('https://api.serpbase.dev/google/search');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].headers['x-api-key']).toBe('sb-key');
    expect(calls[0].body).toEqual({ q: 'hono workers', gl: 'us', hl: 'en' });
  });

  it('recovers the destination from display_url when link is a google redirect, and drops rows without one', async () => {
    const { fetch } = mockFetch(() => json({
      status: 0,
      request_id: 'r-2',
      organic: [
        // live replies put an opaque google.com/goto wrapper in link/url/source_url
        {
          position: 1,
          title: 'Wrapped',
          link: 'https://www.google.com/goto?url=AbC',
          url: 'https://www.google.com/goto?url=AbC',
          source_url: 'https://www.google.com/goto?url=AbC',
          display_url: 'www.reddit.com/r/rust',
          display_link: 'www.reddit.com',
          snippet: '<b>thread</b> &amp; comments',
        },
        {
          position: 2,
          title: 'Breadcrumb',
          link: 'https://www.google.com/goto?url=DeF',
          display_url: 'https://github.com › towfiqi › serpbear',
          snippet: 'repo',
        },
        { position: 3, title: 'No destination', snippet: 'nothing usable' },
        'not an object',
      ],
    }));
    const gateway = createGateway({ ...configFromEnv({ SERPBASE_API_KEY: 'sb-key' }), fetch });

    const result = await gateway.search({ query: 'rust threads' });
    expect(result.results).toEqual([
      { title: 'Wrapped', url: 'https://www.reddit.com/r/rust', snippet: 'thread & comments' },
      { title: 'Breadcrumb', url: 'https://github.com', snippet: 'repo' },
    ]);
  });

  it('passes site: for domains, qdr for recency and cdr for a date range', async () => {
    const { fetch, calls } = mockFetch(() => json({ status: 0, request_id: 'r-3', organic }));
    const gateway = createGateway({ ...configFromEnv({ SERPBASE_API_KEY: 'sb-key' }), fetch });

    await gateway.search({ query: 'hono', search_domain_filter: ['a.com'] });
    expect(calls[0].body).toMatchObject({ q: 'hono site:a.com' });

    await gateway.search({ query: 'hono', search_recency_filter: 'month' });
    expect(calls[1].body).toMatchObject({ tbs: 'qdr:m' });

    await gateway.search({ query: 'hono', search_after_date_filter: '2026-01-01', search_before_date_filter: '2026-03-31' });
    expect(calls[2].body).toMatchObject({ tbs: 'cdr:1,cd_min:1/1/2026,cd_max:3/31/2026' });
  });

  it('treats HTTP 200 with a non-zero status as a failure, not an empty result set', async () => {
    const bad = mockFetch(() => json({ status: 1001, error: 'invalid API key', credits_charged: 0, request_id: 'r-bad' }));
    const gatewayBad = createGateway({ ...configFromEnv({ SERPBASE_API_KEY: 'sb-key' }), fetch: bad.fetch });
    await expect(gatewayBad.search({ query: 'hono' })).rejects.toMatchObject({
      warnings: [{ provider: 'serpbase', code: 'auth', message: 'serpbase: status 1001 invalid API key (request_id r-bad)' }],
    });

    const broke = mockFetch(() => json({ status: 1020, error: 'insufficient credits', credits_charged: 0, request_id: 'r-broke' }));
    const gatewayBroke = createGateway({ ...configFromEnv({ SERPBASE_API_KEY: 'sb-key' }), fetch: broke.fetch });
    await expect(gatewayBroke.search({ query: 'hono' })).rejects.toMatchObject({
      warnings: [{ provider: 'serpbase', code: 'rate_limit' }],
    });

    const noArray = mockFetch(() => json({ status: 0, request_id: 'r-empty' }));
    const gatewayEmpty = createGateway({ ...configFromEnv({ SERPBASE_API_KEY: 'sb-key' }), fetch: noArray.fetch });
    await expect(gatewayEmpty.search({ query: 'hono' })).rejects.toMatchObject({
      warnings: [{ provider: 'serpbase', code: 'upstream', message: 'serpbase: response has no organic array (request_id r-empty)' }],
    });

    const rateLimited = mockFetch(() => json({ error: 'slow down' }, 429));
    const gatewayRate = createGateway({ ...configFromEnv({ SERPBASE_API_KEY: 'sb-key' }), fetch: rateLimited.fetch });
    await expect(gatewayRate.search({ query: 'hono' })).rejects.toMatchObject({
      warnings: [{ provider: 'serpbase', code: 'rate_limit', status: 429 }],
    });
  });

  it('is opt-in: no key means serpbase is not configured', () => {
    expect(configFromEnv({}).providers.serpbase).toBeUndefined();
    expect(configFromEnv({ SERPBASE_API_KEY: 'sb-key', GL: 'gb' }).providers.serpbase).toEqual({ apiKey: 'sb-key', gl: 'gb', hl: undefined });
  });

  it('caps the returned rows at max_results', async () => {
    const { fetch } = mockFetch(() => json({ status: 0, request_id: 'r-4', organic }));
    const gateway = createGateway({ ...configFromEnv({ SERPBASE_API_KEY: 'sb-key' }), fetch });
    const result = await gateway.search({ query: 'hono', max_results: 1 });
    expect(result.results).toHaveLength(1);
  });
});
