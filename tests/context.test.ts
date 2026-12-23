import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { inspect } from 'node:util';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { configFromEnv, createContext, createGateway, type GatewayConfig } from '../src/core/index.ts';
import { createAppFromEnv } from '../src/hono.ts';

const secret = 'synthetic-"\\-context-key';
const row = { title: 'Node documentation', url: 'https://nodejs.org/docs/', description: 'Index description', highlights: { code: 'SUCCESS', highlights: ['Relevant passage', 'Second passage'] } };
let upstream: Server;
let endpoint = '';
let response: unknown;
let status = 200;
let requests: Array<{ path: string; body: Record<string, unknown>; authorization?: string }> = [];

const routedFetch: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  expect(['api.context.dev', 'api.tavily.com']).toContain(url.hostname);
  if (url.hostname === 'api.context.dev') expect(url.href).toBe('https://api.context.dev/v1/web/search');
  return fetch(`${endpoint}${url.hostname === 'api.context.dev' ? '/v1/web/search' : '/tavily'}`, init);
};
const gateway = (overrides: Partial<GatewayConfig> = {}) => createGateway({ ...configFromEnv({ CONTEXT_DEV_API_KEY: secret }), fetch: routedFetch, ...overrides });
const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const safe = (value: unknown) => {
  const text = inspect(value, { depth: 12 }) + JSON.stringify(value);
  expect(text).not.toContain(secret);
  expect(text).not.toContain(JSON.stringify(secret).slice(1, -1));
};

beforeAll(async () => {
  upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Record<string, unknown>;
    requests.push({ path: req.url ?? '', body, authorization: req.headers.authorization });
    if (body.query === 'disconnect') { req.socket.destroy(); return; }
    if (body.query === 'stall-header') return;
    if (body.query === 'stall-body') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"results":'); return; }
    res.writeHead(req.url === '/tavily' ? 200 : status, { 'Content-Type': 'application/json', Location: `${endpoint}/credential-trap` });
    res.end(req.url === '/tavily' ? JSON.stringify({ results: [{ title: 'Backup', url: 'https://example.org/', content: 'Backup passage' }] }) : typeof response === 'string' ? response : JSON.stringify(response));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
});
afterAll(async () => { upstream.closeAllConnections(); await new Promise<void>((resolve) => upstream.close(() => resolve())); });
beforeEach(() => { response = { results: [row] }; status = 200; requests = []; });

describe('Context native gateway integration', () => {
  it('stays unconfigured without a key and offers search only when explicitly configured', async () => {
    expect(configFromEnv({}).providers).not.toHaveProperty('context');
    expect(configFromEnv({ SEARCH_SERVICE: 'context' }).providers).not.toHaveProperty('context');
    expect(configFromEnv({ CONTEXT_DEV_API_KEY: secret }).providers.context).toEqual({ apiKey: secret });
    expect(createContext({ apiKey: secret }).news).toBeUndefined();
    expect(createContext({ apiKey: secret }).crawl).toBeUndefined();
    const empty = createGateway({ providers: {}, fetch: routedFetch });
    await expect(empty.search({ query: 'docs' })).rejects.toMatchObject({ status: 503, code: 'no_provider' });
    expect(gateway().chain('news')).toEqual([]);
    expect(gateway().chain('crawl')).toEqual([]);
    expect(requests).toHaveLength(0);
  });

  it('serves the public REST entrypoint over real HTTP with Highlights and the caller result cap', async () => {
    response = { results: [row, { ...row, url: 'https://example.org/' }] };
    const app = createAppFromEnv({ CONTEXT_DEV_API_KEY: secret }, { gateway: { fetch: routedFetch } });
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/search`;
      const res = await post(url, { query: 'Node docs', max_results: 1 });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ provider: 'context', results: [{ title: row.title, url: row.url, snippet: 'Relevant passage\nSecond passage' }] });
      expect(body.results).toHaveLength(1);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ path: '/v1/web/search', authorization: `Bearer ${secret}`, body: { query: 'Node docs', numResults: 1, highlightsOptions: { enabled: true } } });
      safe(body);
    } finally { if ('closeAllConnections' in server) server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  });

  it('dispatches the same provider through the public MCP HTTP transport', async () => {
    const app = createAppFromEnv({ CONTEXT_DEV_API_KEY: secret }, { gateway: { fetch: routedFetch } });
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
    const client = new Client({ name: 'context-native-test', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`)));
      const result = await client.callTool({ name: 'search', arguments: { query: 'Node docs' } });
      expect(result.isError).not.toBe(true);
      expect(JSON.parse((result.content as Array<{ text: string }>)[0].text)).toMatchObject({ provider: 'context', results: [{ url: row.url, snippet: 'Relevant passage\nSecond passage' }] });
      safe(result);
    } finally { await client.close(); if ('closeAllConnections' in server) server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  });

  it('reports empty results and labels descriptions when Highlights are unavailable', async () => {
    response = { results: [] };
    expect((await gateway().search({ query: 'empty' })).results).toEqual([]);
    for (const highlights of [null, { code: 'WEBSITE_ACCESS_ERROR', highlights: ['FAILED_PASSAGE'] }, { code: 'SUCCESS', highlights: [] }, { code: 'SUCCESS', highlights: [' '] }]) {
      response = { results: [{ ...row, highlights }] };
      expect((await gateway().search({ query: 'fallback' })).results[0].snippet).toBe('Description (Highlights unavailable): Index description');
    }
  });

  it('uses the native default count and bounds result counts and Unicode snippets', async () => {
    response = { results: Array.from({ length: 55 }, (_, i) => ({ ...row, url: `https://example.org/${i}`, highlights: { code: 'SUCCESS', highlights: ['界'.repeat(1300)] } })) };
    expect((await gateway().search({ query: 'docs' })).results).toHaveLength(10);
    expect(requests[0].body.numResults).toBe(10);
    const result = await gateway().search({ query: 'docs', max_results: 50 });
    expect(result.results).toHaveLength(50);
    expect(requests[1].body.numResults).toBe(50);
    expect(Array.from(result.results[0].snippet)).toHaveLength(1000);
  });

  it.each([
    {}, { results: null }, { results: [], partial: true }, { results: [], partial: null }, { results: [null] },
    { results: [{ ...row, url: 'https://u:p@example.org/' }] }, { results: [{ ...row, url: 'file:///etc/passwd' }] },
    { results: [{ ...row, url: 'https://example.org/a b' }] }, { results: [{ ...row, title: 1 }] },
    { results: [{ ...row, highlights: { code: 'SUCCESS', highlights: [null] } }] },
    { results: [{ ...row, highlights: { code: 'SUCCESS' } }] },
    { results: [{ ...row, highlights: { code: 1, highlights: [] } }] }, '{bad JSON',
  ])('fails malformed or partial responses safely: %j', async (payload) => {
    response = payload;
    const error = await gateway().search({ query: 'malformed' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'all_providers_failed', warnings: [{ provider: 'context', code: 'upstream' }] });
    safe(error);
  });

  it.each([301, 400, 401, 402, 403, 429, 500])('keeps HTTP %s failures safe and does not follow redirects', async (code) => {
    status = code; response = { error: { message: secret, escaped: JSON.stringify(secret) } };
    const error = await gateway().search({ query: 'failure' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ warnings: [{ provider: 'context', status: code, code: code === 401 || code === 403 ? 'auth' : code === 429 ? 'rate_limit' : code >= 400 && code < 500 ? 'bad_request' : 'upstream' }] });
    expect(requests).toHaveLength(1);
    safe(error);
  });

  it('rejects unsupported filters, invalid keys and invalid queries before HTTP', async () => {
    for (const filter of [{ country: 'US' }, { search_language_filter: ['en'] }, { search_domain_filter: ['nodejs.org'] }, { search_recency_filter: 'day' as const }, { search_after_date_filter: '2026-01-01' }, { search_before_date_filter: '2026-02-01' }]) {
      await expect(gateway().search({ query: 'docs', ...filter })).rejects.toMatchObject({ warnings: [{ code: 'unsupported' }] });
    }
    for (const key of ['', ' ', '<your-context-key>', 'YOUR_API_KEY', 'bad\nkey']) {
      await expect(gateway({ providers: { context: { apiKey: key } } }).search({ query: 'docs' })).rejects.toMatchObject({ warnings: [{ code: 'auth' }] });
    }
    await expect(gateway().search({ query: '界'.repeat(501) })).rejects.toMatchObject({ warnings: [{ code: 'bad_request' }] });
    expect(requests).toHaveLength(0);
    await gateway().search({ query: '界'.repeat(500) });
    expect(requests).toHaveLength(1);
  });

  it.each(['stall-header', 'stall-body', 'disconnect'])('inherits native cancellation/timeout for %s', async (query) => {
    const error = await gateway({ timeoutMs: 40 }).search({ query }).catch((e: unknown) => e);
    expect(error).toMatchObject({ warnings: [{ code: query === 'disconnect' ? 'network' : 'timeout' }] });
    safe(error);
  });

  it('bounds a decoded response even when it begins with valid JSON', async () => {
    response = JSON.stringify({ results: [] }) + ' '.repeat(2 * 1024 * 1024);
    await expect(gateway().search({ query: 'large' })).rejects.toMatchObject({ warnings: [{ code: 'upstream' }] });
  });

  it('sanitizes thrown transport errors and causes without reflecting raw or escaped credentials', async () => {
    const fetchFailure = (async () => { throw new Error(JSON.stringify(secret), { cause: new Error(secret) }); }) as typeof fetch;
    const error = await gateway({ fetch: fetchFailure }).search({ query: 'network' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ warnings: [{ code: 'network' }] });
    safe(error);
  });

  it('preserves fallback ordering and does not continue after caller cancellation', async () => {
    status = 401;
    const g = gateway({ providers: { context: { apiKey: secret }, tavily: { apiKey: 'backup' } }, chain: ['context', 'tavily'] });
    expect(await g.search({ query: 'fallback' })).toMatchObject({ provider: 'tavily', results: [{ title: 'Backup' }], warnings: [{ provider: 'context', code: 'auth' }] });
    requests = []; status = 200;
    const controller = new AbortController();
    const pending = g.search({ query: 'stall-body' }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests.map((r) => r.path)).toEqual(['/v1/web/search']);
  });
});

describe('Context domain filters (opt-in)', () => {
  const enabled = (extra: Partial<GatewayConfig> = {}) => createGateway({ providers: { context: { apiKey: secret, domainFilters: true } }, fetch: routedFetch, ...extra });
  const domainRows = [
    { ...row, url: 'https://docs.nodejs.org/api/' },
    { ...row, url: 'https://nodejs.org.evil.example/' },
    { ...row, url: 'https://notnodejs.org/' },
    { ...row, url: 'https://nodejs.org/' },
    { ...row, url: 'https://docs.nodejs.org./api/' },
    { ...row, url: 'https://nodejs.org../' },
  ];
  const contextCalls = () => requests.filter((r) => r.path === '/v1/web/search');

  it('accepts true, 1, yes and on (the shared bool setting), treats unset, empty and unknown values as off, and needs a key', () => {
    expect(configFromEnv({ CONTEXT_DEV_API_KEY: secret }).providers.context).toEqual({ apiKey: secret });
    for (const value of ['', 'false', '0', 'enabled']) {
      expect(configFromEnv({ CONTEXT_DEV_API_KEY: secret, CONTEXT_DEV_DOMAIN_FILTERS: value }).providers.context).toEqual({ apiKey: secret });
    }
    for (const value of ['true', '1', 'yes', 'on', 'TRUE']) {
      expect(configFromEnv({ CONTEXT_DEV_API_KEY: secret, CONTEXT_DEV_DOMAIN_FILTERS: value }).providers.context).toEqual({ apiKey: secret, domainFilters: true });
    }
    expect(configFromEnv({ CONTEXT_DEV_DOMAIN_FILTERS: 'true' }).providers).not.toHaveProperty('context');
  });

  it('refuses domain filters when the flag is unset or off, with no request', async () => {
    const off = createGateway({ providers: { context: { apiKey: secret, domainFilters: false } }, fetch: routedFetch });
    for (const g of [gateway(), off]) {
      await expect(g.search({ query: 'node', search_domain_filter: ['nodejs.org'] })).rejects.toMatchObject({ warnings: [{ provider: 'context', code: 'unsupported' }] });
    }
    expect(requests).toHaveLength(0);
  });

  it('sends a domain-only search as top-level includeDomains and keeps only the allowed hosts', async () => {
    response = { results: domainRows };
    const result = await enabled().search({ query: 'node docs', max_results: 4, search_domain_filter: ['NodeJS.org', 'nodejs.org', 'xn--bcher-kva.de'] });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ path: '/v1/web/search', authorization: `Bearer ${secret}`, body: { query: 'node docs', numResults: 4, highlightsOptions: { enabled: true }, includeDomains: ['nodejs.org', 'xn--bcher-kva.de'] } });
    expect(result.results.map((r) => r.url)).toEqual(['https://docs.nodejs.org/api/', 'https://nodejs.org/', 'https://docs.nodejs.org./api/']);
  });

  it('refuses mixed filters and invalid domain lists before any request', async () => {
    const cases: Array<Record<string, unknown>> = [
      { search_domain_filter: ['nodejs.org'], country: 'US' },
      { search_domain_filter: ['nodejs.org', '0x7f.0x1'] },
      ...['https://nodejs.org', 'nodejs.org/docs', 'nodejs.org.', '*.nodejs.org', 'localhost', 'nodejs.org,evil.example', '\u212Aubuntu.com', '0x7f.0x1', '127.1', '0177.0.0.1']
        .map((domain) => ({ search_domain_filter: [domain] })),
    ];
    for (const extra of cases) {
      await expect(enabled().search({ query: 'node', ...extra })).rejects.toMatchObject({ warnings: [{ provider: 'context' }] });
    }
    expect(requests).toHaveLength(0);
  });

  it('keeps subdomains and drops lookalikes before any page is crawled', async () => {
    const crawled: string[] = [];
    const withJina: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith('https://r.jina.ai/')) return routedFetch(input, init);
      const target = url.slice('https://r.jina.ai/'.length);
      crawled.push(target);
      return Response.json({ data: { url: target, title: 'Page', content: 'page body' } });
    };
    response = { results: domainRows };
    const g = createGateway({ providers: { context: { apiKey: secret, domainFilters: true }, jina: {} }, chain: ['context'], chains: { crawl: ['jina'] }, fetch: withJina });
    const result = await g.search({ query: 'node', max_results: 4, crawl_results: 4, search_domain_filter: ['nodejs.org'] });
    expect(result.results.map((r) => r.url)).toEqual(['https://docs.nodejs.org/api/', 'https://nodejs.org/', 'https://docs.nodejs.org./api/']);
    expect(result.results.map((r) => r.content)).toEqual(['page body', 'page body', 'page body']);
    expect(crawled).toEqual(['https://docs.nodejs.org/api/', 'https://nodejs.org/', 'https://docs.nodejs.org./api/']);
  });

  it('keeps the domain-search cache key apart across the flag, and leaves unfiltered keys unchanged', async () => {
    const store = new Map<string, string>();
    const shared = { get: async (key: string) => store.get(key) ?? null, set: async (key: string, value: string) => { store.set(key, value); } };
    const withFlag = (on: boolean) => createGateway({
      providers: { context: on ? { apiKey: secret, domainFilters: true } : { apiKey: secret }, tavily: { apiKey: 'backup' } },
      chain: ['context', 'tavily'],
      fetch: routedFetch,
      cache: shared,
      cacheTtlSeconds: 60,
    });
    const on = withFlag(true);
    const off = withFlag(false);
    const domain = { query: 'node', search_domain_filter: ['nodejs.org'] };
    response = { results: domainRows };

    // An enabled result must not be replayed to a gateway without the flag.
    expect(await on.search(domain)).toMatchObject({ provider: 'context' });
    expect(await off.search(domain)).toMatchObject({ provider: 'tavily', warnings: [{ provider: 'context', code: 'unsupported' }] });
    expect(contextCalls()).toHaveLength(1);

    // A fallback cached without the flag must not satisfy an enabled gateway.
    store.clear();
    requests = [];
    await off.search(domain);
    expect(await on.search(domain)).toMatchObject({ provider: 'context' });
    expect(contextCalls()).toHaveLength(1);

    // Unfiltered searches keep the original key and are still shared across the flag.
    store.clear();
    requests = [];
    await off.search({ query: 'node' });
    expect(await on.search({ query: 'node' })).toMatchObject({ cached: true });
    expect([...store.keys()]).toEqual([`search:${JSON.stringify([['node'], { maxResults: 10 }, ['context', 'tavily']])}`]);
    expect(requests).toHaveLength(1);
  });
});
