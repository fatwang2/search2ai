import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CLAUDE_MEM_HOSTED_MCP_URL,
  CLAUDE_MEM_MAX_RESPONSE_BYTES,
  CLAUDE_MEM_MCP_COMMAND,
  CLAUDE_MEM_USER_AGENT,
  ClaudeMemClient,
  createClaudeMemClient,
  extractTimelineObservationIds,
  redactSecrets,
  scrubPrivateTags,
  validateWorkerUrl,
} from '../src/core/claude-mem.ts';
import { createGateway } from '../src/core/gateway.ts';
import { createAppFromEnv } from '../src/hono.ts';
import { createMcpServer } from '../src/mcp/server.ts';

interface CapturedRequest {
  method: string;
  url: string;
  pathname: string;
  searchParams: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: unknown;
}

type RouteHandler = (req: CapturedRequest, res: http.ServerResponse, rawReq: http.IncomingMessage) => void;

describe('claude-mem (:37777) bridge', () => {
  let server: http.Server;
  let baseUrl: string;
  let captured: CapturedRequest[] = [];
  let customRoute: RouteHandler | null = null;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const parsedUrl = new URL(req.url ?? '/', baseUrl);
        let jsonBody: unknown;
        if (body) {
          try {
            jsonBody = JSON.parse(body);
          } catch {
            jsonBody = body;
          }
        }
        const entry: CapturedRequest = {
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          pathname: parsedUrl.pathname,
          searchParams: parsedUrl.searchParams,
          headers: req.headers,
          body,
          json: jsonBody,
        };
        captured.push(entry);

        if (customRoute) {
          customRoute(entry, res, req);
          return;
        }

        const sendJson = (status: number, payload: unknown) => {
          const text = JSON.stringify(payload);
          res.writeHead(status, {
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(text, 'utf8')),
          });
          res.end(text);
        };

        if (entry.pathname === '/api/health') {
          sendJson(200, { status: 'ok', version: '17.18.1' });
          return;
        }
        if (entry.pathname === '/api/search') {
          const project = entry.searchParams.get('project') ?? 'search2ai';
          sendJson(200, {
            observations: [
              { id: 101, project, title: 'Search Hit', obs_type: 'decision', type: 'observation' },
              { id: 999, project: 'other-project', title: 'Foreign Hit', obs_type: 'decision', type: 'observation' },
              { id: 998, project: null, title: 'Null Project Hit' },
              { id: 997, title: 'Missing Project Hit' },
            ],
            sessions: [{ id: 's1', project, title: 'Session 1' }],
            prompts: [{ id: 'p1', project: 'other-project', title: 'Foreign Prompt' }],
          });
          return;
        }
        if (entry.pathname === '/api/context/semantic') {
          sendJson(200, {
            context: 'Use Hono and Workers KV for gateway caching.',
            count: 1,
          });
          return;
        }
        if (entry.pathname === '/api/timeline') {
          const project = entry.searchParams.get('project') ?? 'search2ai';
          sendJson(200, {
            observations: [
              { id: 101, project, title: 'Anchor Obs' },
              { id: 999, project: 'other-project', title: 'Foreign Obs' },
            ],
            content: [
              {
                type: 'text',
                text: [
                  '# User Prompt #77',
                  'Fixed issue #888 in parser and PR #777.',
                  '| #102 | decision | Timeline table row |',
                  '- #103: Bullet observation',
                ].join('\n'),
              },
            ],
          });
          return;
        }
        if (entry.pathname === '/api/observations/batch') {
          const project = ((entry.json as Record<string, unknown>)?.project as string) ?? 'search2ai';
          sendJson(200, {
            observations: [
              { id: 101, project, title: 'Obs 101', obs_type: 'decision', type: 'observation' },
              { id: 102, project, title: 'Obs 102', obs_type: 'discovery', type: 'observation' },
              { id: 555, project: 'other-project', title: 'Foreign 555' },
            ],
          });
          return;
        }
        if (entry.pathname === '/api/memory/save') {
          sendJson(200, { success: true, saved: true, id: 201 });
          return;
        }
        sendJson(404, { error: 'not found' });
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    captured = [];
    customRoute = null;
  });

  it('is disabled by default with zero startup work and zero network requests', async () => {
    const client = createClaudeMemClient({ workerUrl: baseUrl, project: 'search2ai' });
    expect(client.enabled).toBe(false);
    expect(client.allowSave).toBe(false);

    expect((await client.health()).disabled).toBe(true);
    expect((await client.search({ query: 'test' })).disabled).toBe(true);
    expect((await client.semanticContext({ query: 'long enough semantic query text' })).disabled).toBe(true);
    expect((await client.timeline({ query: 'test' })).disabled).toBe(true);
    expect((await client.getObservationsBatch({ ids: [1] })).disabled).toBe(true);
    expect((await client.recall({ query: 'test' })).disabled).toBe(true);
    expect((await client.saveMemory({ text: 'secret' })).disabled).toBe(true);
    expect(captured).toHaveLength(0);
  });

  it('keeps MCP server unchanged when disabled and exposes opt-in tools only when enabled', async () => {
    const gateway = createGateway({ providers: {} });
    const appDefault = createAppFromEnv({});
    const listDefault = await appDefault.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const defaultPayload = (await listDefault.json()) as { result: { tools: Array<{ name: string }> } };
    expect(defaultPayload.result.tools.map((t) => t.name).sort()).toEqual(['crawl', 'news', 'search']);

    // Opt-in enabled (read-only by default: allowSave=false -> only claude_mem_recall added)
    const appOptIn = createAppFromEnv({
      CLAUDE_MEM_ENABLED: 'true',
      CLAUDE_MEM_PROJECT: 'search2ai',
      CLAUDE_MEM_URL: baseUrl,
    });
    const listOptIn = await appOptIn.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const optInPayload = (await listOptIn.json()) as { result: { tools: Array<{ name: string }> } };
    expect(optInPayload.result.tools.map((t) => t.name).sort()).toEqual([
      'claude_mem_recall',
      'crawl',
      'news',
      'search',
    ]);

    const mcpSave = createMcpServer(gateway, '0.3.2', {
      claudeMem: { enabled: true, allowSave: true, project: 'search2ai', workerUrl: baseUrl },
    });
    expect(mcpSave).toBeDefined();
    expect(CLAUDE_MEM_MCP_COMMAND).toBe('npx -y claude-mem@17.18.1 mcp');
    expect(CLAUDE_MEM_HOSTED_MCP_URL).toBe('https://cmem.ai/api/mcp');
  });

  it('sends clean User-Agent, never sends browser headers, and omits auth headers on /api/health', async () => {
    const client = new ClaudeMemClient({
      enabled: true,
      workerUrl: baseUrl,
      project: 'search2ai',
      token: 'tok-live-123',
    });

    const healthRes = await client.health();
    expect(healthRes.ok).toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0].headers['user-agent']).toBe(CLAUDE_MEM_USER_AGENT);
    expect(captured[0].headers['origin']).toBeUndefined();
    expect(captured[0].headers['referer']).toBeUndefined();
    expect(Object.keys(captured[0].headers).some((h) => h.startsWith('sec-fetch-'))).toBe(false);
    expect(captured[0].headers['x-claude-mem-token']).toBeUndefined();
    expect(captured[0].headers['authorization']).toBeUndefined();

    const searchRes = await client.search({ query: 'hono cache', obsType: 'decision', kind: 'observations' });
    expect(searchRes.ok).toBe(true);
    expect(captured).toHaveLength(2);
    expect(captured[1].headers['x-claude-mem-token']).toBe('tok-live-123');
    expect(captured[1].headers['authorization']).toBe('Bearer tok-live-123');
    expect(captured[1].searchParams.get('format')).toBe('json');
    expect(captured[1].searchParams.get('obs_type')).toBe('decision');
    expect(captured[1].searchParams.get('type')).toBe('observations');
    expect(searchRes.data?.observations.map((o) => o.id)).toEqual([101]);
    expect(searchRes.data?.observations[0].obs_type).toBe('decision');
    expect(searchRes.data?.observations[0].type).toBe('observation');
    expect(searchRes.data?.prompts).toEqual([]);
  });

  it('enforces >= 20 char threshold on /api/context/semantic, parses {context, count}, and falls back on short/failed queries', async () => {
    const client = createClaudeMemClient({ enabled: true, workerUrl: baseUrl, project: 'search2ai' });

    // Blank query -> 0 HTTP calls
    const blank = await client.semanticContext({ query: '   ' });
    expect(blank.ok).toBe(true);
    expect(blank.skipped).toBe(true);
    expect(captured).toHaveLength(0);

    // 19 chars -> falls back to GET /api/search?format=json without calling /api/context/semantic
    const q19 = '1234567890123456789';
    expect(q19.length).toBe(19);
    const shortRes = await client.semanticContext({ query: q19 });
    expect(shortRes.ok).toBe(true);
    expect(shortRes.data?.usedSemantic).toBe(false);
    expect(captured.map((c) => c.pathname)).toEqual(['/api/search']);

    // 20 chars -> calls POST /api/context/semantic and parses {context, count}
    captured = [];
    const q20 = '12345678901234567890';
    expect(q20.length).toBe(20);
    const semRes = await client.semanticContext({ query: q20 });
    expect(semRes.ok).toBe(true);
    expect(semRes.data?.usedSemantic).toBe(true);
    expect(semRes.data?.context).toBe('Use Hono and Workers KV for gateway caching.');
    expect(semRes.data?.count).toBe(1);
    expect(captured.map((c) => c.pathname)).toEqual(['/api/context/semantic']);
    expect(captured[0].json).toEqual({ q: q20, project: 'search2ai' });

    // Semantic endpoint 500 -> falls back to GET /api/search?format=json
    captured = [];
    customRoute = (req, res) => {
      if (req.pathname === '/api/context/semantic') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ observations: [{ id: 7, project: 'search2ai', title: 'Fallback' }] }));
    };
    const fbRes = await client.semanticContext({ query: q20 });
    expect(fbRes.ok).toBe(true);
    expect(fbRes.data?.usedSemantic).toBe(false);
    expect(fbRes.data?.observations.map((o) => o.id)).toEqual([7]);
    expect(captured.map((c) => c.pathname)).toEqual(['/api/context/semantic', '/api/search']);
  });

  it('enforces anchor XOR query, isError check, User Prompt/inline prose ignoring on /api/timeline, and countAccess: false on batch', async () => {
    const client = createClaudeMemClient({ enabled: true, workerUrl: baseUrl, project: 'search2ai' });

    // Neither anchor nor query -> refused locally
    const neither = await client.timeline({});
    expect(neither.ok).toBe(false);
    // Both anchor and query -> refused locally
    const both = await client.timeline({ anchor: 101, query: 'abc' });
    expect(both.ok).toBe(false);
    expect(captured).toHaveLength(0);

    // Valid timeline -> ignores User Prompt #77 and inline #888 / #777, excludes cross-project #999
    const tl = await client.timeline({ anchor: 101 });
    expect(tl.ok).toBe(true);
    expect(tl.data?.observationIds).toEqual([101, 102, 103]);

    // isError: true fails closed BEFORE parsing IDs
    customRoute = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ isError: true, observations: [{ id: 101, project: 'search2ai' }] }));
    };
    const tlErr = await client.timeline({ anchor: 101 });
    expect(tlErr.ok).toBe(false);
    expect(tlErr.error).toContain('isError');

    // Batch always sends countAccess: false and filters cross-project rows
    customRoute = null;
    captured = [];
    const batch = await client.getObservationsBatch({ ids: [101, 102, 555] });
    expect(batch.ok).toBe(true);
    expect(captured[0].json).toEqual({ ids: [101, 102, 555], project: 'search2ai', countAccess: false });
    expect(batch.data?.observations.map((o) => o.id)).toEqual([101, 102]);

    // Full 3-step progressive recall
    captured = [];
    const rec = await client.recall({ query: 'gateway caching strategy with workers kv' });
    expect(rec.ok).toBe(true);
    expect(rec.usedSemantic).toBe(true);
    expect(rec.context).toContain('Workers KV');
    expect(rec.observationIds).toEqual([101, 102, 103]);
    expect(rec.observations.map((o) => o.id)).toEqual([101, 102]);
    expect(captured.map((c) => c.pathname)).toEqual([
      '/api/context/semantic',
      '/api/timeline',
      '/api/observations/batch',
    ]);
  });

  it('extractTimelineObservationIds ignores inline prose #n and cross-project rows', () => {
    const out = extractTimelineObservationIds(
      {
        observations: [
          { id: 10, project: 'p1', title: 'Valid' },
          { id: 20, project: 'p2', title: 'Cross-project' },
          { id: 30, project: 'p1', title: 'User Prompt #30' },
        ],
        text: 'User Prompt #99\nDiscussed #404 in PR #505\n| #11 | decision | Row |\n### #12: Title',
      },
      'p1'
    );
    expect(out.observationIds).toEqual([10, 11, 12]);
  });

  it('scrubs <private> tags in linear time with reconstructed closer guard, scan-cap/pass-exhaustion fail-closed, and secret redaction', () => {
    // Nested + quoted attributes + stray closer + unclosed opener
    expect(scrubPrivateTags('a <private attr="x>y">HIDDEN</private> b').text).toBe('a  b');
    expect(scrubPrivateTags("a <private attr='x>y'>HIDDEN</private> b").text).toBe('a  b');
    expect(scrubPrivateTags('a </private> b').text).toBe('a  b');
    expect(scrubPrivateTags('a <private attr="unclosed>SECRET').text).toBe('a ');
    expect(scrubPrivateTags('a <private>outer <private>inner</private> still</private> b').text).toBe('a  b');

    // Reconstructed </private> closer must NOT pop original outer <private> scope
    expect(scrubPrivateTags('<private></pri<private>x</private>vate>SECRET</private>').text).toBe('');
    expect(scrubPrivateTags('<private>A</pri<private>x</private>vate>SECRET').text).toBe('');

    // Reconstructed outer opener also scrubbed across bounded passes
    expect(scrubPrivateTags('<pri<private>x</private>vate>SECRET</private>').text).toBe('');

    // Scan-cap truncation fails closed
    const capped = scrubPrivateTags('hello <private>world</private>', { maxOps: 3 });
    expect(capped.failed).toBe(true);
    expect(capped.truncated).toBe(true);
    expect(capped.text).toBe('');

    // Pass exhaustion fails closed
    const exhausted = scrubPrivateTags('<pri<private>x</private>vate>SECRET</private>', { maxPasses: 1 });
    expect(exhausted.failed).toBe(true);
    expect(exhausted.truncated).toBe(true);
    expect(exhausted.text).toBe('');

    // Linear-time adversarial input check
    const huge = '<private>' + 'a<'.repeat(25_000) + '</private>ok';
    const t0 = performance.now();
    const hugeRes = scrubPrivateTags(huge);
    const dt = performance.now() - t0;
    expect(hugeRes.failed).toBe(false);
    expect(hugeRes.text).toBe('ok');
    expect(dt).toBeLessThan(500);

    // Case-insensitive secret redaction across keys & values
    const redacted = redactSecrets({
      'bearer tok_abc123456789': 'sk-proj-secret1234567890',
      gh: 'ghp_1234567890abcdef and github_pat_1234567890abcdef',
      gcp: 'AIzaSyDummyKey1234567890',
      aws: 'AKIA1234567890ABCDEF',
      slack: 'xoxb-123456789-abcdef',
      pem: '-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----',
    });
    expect(JSON.stringify(redacted)).not.toMatch(/tok_abc|sk-proj|ghp_|github_pat_|AIza|AKIA|xoxb-|MIIE/);
  });

  it('enforces save opt-in, project fail-closed, scan-cap refusal, and 2xx refusal checks', async () => {
    // Default allowSave=false -> 0 HTTP calls
    const readOnlyClient = createClaudeMemClient({ enabled: true, workerUrl: baseUrl, project: 'search2ai' });
    const denied = await readOnlyClient.saveMemory({ text: 'fact' });
    expect(denied.ok).toBe(false);
    expect(denied.saved).toBe(false);
    expect(denied.refused).toBe(true);
    expect(captured).toHaveLength(0);

    // Empty / unconfigured project -> fail closed with 0 HTTP calls
    const noProj = createClaudeMemClient({ enabled: true, allowSave: true, workerUrl: baseUrl });
    expect((await noProj.search({ query: 'abc' })).ok).toBe(false);
    expect((await noProj.saveMemory({ text: 'fact' })).ok).toBe(false);
    expect((await noProj.saveMemory({ text: 'fact', project: '   ' })).ok).toBe(false);
    expect((await noProj.saveMemory({ text: 'fact', project: 'bad\nproj' })).ok).toBe(false);
    expect(captured).toHaveLength(0);

    const writeClient = createClaudeMemClient({
      enabled: true,
      allowSave: true,
      workerUrl: baseUrl,
      project: 'search2ai',
      token: 'save-tok',
    });

    // Empty after redaction -> 0 HTTP calls
    const emptyAfter = await writeClient.saveMemory({ text: '<private>all secret</private>' });
    expect(emptyAfter.ok).toBe(false);
    expect(emptyAfter.saved).toBe(false);
    expect(captured).toHaveLength(0);

    // Scan-cap truncated write -> 0 HTTP calls + truncated: true
    const cappedSave = await writeClient.saveMemory({
      text: 'important fact',
      _scrubOptions: { maxOps: 2 },
    });
    expect(cappedSave.ok).toBe(false);
    expect(cappedSave.saved).toBe(false);
    expect(cappedSave.truncated).toBe(true);
    expect(captured).toHaveLength(0);

    // Default un-monkeypatched finite scan cap refuses oversized payloads locally with 0 HTTP calls
    const oversizedSave = await writeClient.saveMemory({ text: 'A'.repeat(600_000) });
    expect(oversizedSave.ok).toBe(false);
    expect(oversizedSave.saved).toBe(false);
    expect(oversizedSave.truncated).toBe(true);
    expect(oversizedSave.refused).toBe(true);
    expect(captured).toHaveLength(0);

    const oversizedTitleSave = await writeClient.saveMemory({
      text: 'short safe body',
      title: 'T'.repeat(250_000),
    });
    expect(oversizedTitleSave.ok).toBe(false);
    expect(oversizedTitleSave.saved).toBe(false);
    expect(oversizedTitleSave.truncated).toBe(true);
    expect(captured).toHaveLength(0);

    const oversizedMetaSave = await writeClient.saveMemory({
      text: 'short safe body',
      metadata: { bulk: Array.from({ length: 500 }, () => 'M'.repeat(500)) },
    });
    expect(oversizedMetaSave.ok).toBe(false);
    expect(oversizedMetaSave.saved).toBe(false);
    expect(oversizedMetaSave.truncated).toBe(true);
    expect(captured).toHaveLength(0);

    // Valid redacted save sends X-Claude-Mem-Token + Bearer
    const okSave = await writeClient.saveMemory({
      text: 'Keep bearer abcdef123456 and <private>hidden</private> safe',
      title: 'Token sk-1234567890abcdef note',
      metadata: { 'AIza1234567890ab': 'ghp_1234567890abcdef' },
    });
    expect(okSave.ok).toBe(true);
    expect(okSave.saved).toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0].headers['x-claude-mem-token']).toBe('save-tok');
    expect(captured[0].headers['authorization']).toBe('Bearer save-tok');
    expect(JSON.stringify(captured[0].json)).not.toMatch(/abcdef123456|hidden|sk-1234567890|AIza1234|ghp_1234/);

    // 2xx refusal flag check
    customRoute = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ saved: false, reason: 'quota' }));
    };
    const workerRefused = await writeClient.saveMemory({ text: 'fact' });
    expect(workerRefused.ok).toBe(false);
    expect(workerRefused.saved).toBe(false);
    expect(workerRefused.refused).toBe(true);
  });

  it('revalidates workerUrl + live token per request, enforces loopback/https/no-redirect/size-cap/truncation, and degrades offline', async () => {
    expect(validateWorkerUrl('http://127.0.0.1:37777')).toBe('http://127.0.0.1:37777');
    expect(validateWorkerUrl('http://[::1]:37777')).toBe('http://[::1]:37777');
    expect(validateWorkerUrl('http://[::ffff:127.0.0.1]:37777')).toBe('http://[::ffff:7f00:1]:37777');
    expect(() => validateWorkerUrl('http://user:pass@127.0.0.1:37777')).toThrow();
    expect(() => validateWorkerUrl('http://127.0.0.1:37777/?x=1')).toThrow();
    expect(() => validateWorkerUrl('https://remote.example.com', false)).toThrow();
    expect(() => validateWorkerUrl('http://remote.example.com', true, true)).toThrow();
    expect(validateWorkerUrl('https://remote.example.com', true, true)).toBe('https://remote.example.com');

    // Post-init config mutation revalidation
    let liveToken = 'tok-1';
    const client = new ClaudeMemClient({
      enabled: true,
      workerUrl: baseUrl,
      project: 'search2ai',
      getToken: () => liveToken,
    });
    expect((await client.search({ query: 'abc' })).ok).toBe(true);
    expect(captured[0].headers['x-claude-mem-token']).toBe('tok-1');

    // Token update picked up live
    liveToken = 'tok-2';
    expect((await client.search({ query: 'abc' })).ok).toBe(true);
    expect(captured[1].headers['x-claude-mem-token']).toBe('tok-2');

    // Post-init URL mutation to non-loopback -> blocked with 0 HTTP calls
    captured = [];
    client.config.workerUrl = 'https://evil.example.com';
    const blockedMutation = await client.search({ query: 'abc' });
    expect(blockedMutation.ok).toBe(false);
    expect(blockedMutation.refused).toBe(true);
    expect(captured).toHaveLength(0);
    client.config.workerUrl = baseUrl;

    // 302 redirect refused
    customRoute = (_req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:37777/other' });
      res.end();
    };
    const redir = await client.health();
    expect(redir.ok).toBe(false);
    expect(redir.refused).toBe(true);

    // Declared Content-Length > 1 MiB refused
    customRoute = (_req, res) => {
      res.writeHead(200, { 'Content-Length': String(CLAUDE_MEM_MAX_RESPONSE_BYTES + 1) });
      res.end();
    };
    const oversized = await client.health();
    expect(oversized.ok).toBe(false);
    expect(oversized.refused).toBe(true);

    // Truncated stream (!res.complete / Content-Length mismatch) caught cleanly
    customRoute = (_req, res) => {
      res.writeHead(200, { 'Content-Length': '100', 'Content-Type': 'application/json' });
      res.write('{"partial":');
      res.socket?.destroy();
    };
    const truncated = await client.health();
    expect(truncated.ok).toBe(false);
    expect(truncated.offline).toBe(true);

    // Invalid JSON caught cleanly
    customRoute = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '3' });
      res.end('{no');
    };
    const badJson = await client.health();
    expect(badJson.ok).toBe(false);
    expect(badJson.offline).toBe(true);

    // Streaming response > 1 MiB without Content-Length refused
    customRoute = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const chunk = 'x'.repeat(300_000);
      res.write('{"d":"' + chunk);
      res.write(chunk);
      res.write(chunk);
      res.write(chunk);
      res.end('"}');
    };
    const streamOversized = await client.health();
    expect(streamOversized.ok).toBe(false);
    expect(streamOversized.refused).toBe(true);

    // Locked CLAUDE_MEM_PROJECT blocks mismatched caller project
    const locked = createClaudeMemClient({
      enabled: true,
      workerUrl: baseUrl,
      env: { CLAUDE_MEM_PROJECT: 'locked-proj' },
    });
    const mismatch = await locked.search({ query: 'abc', project: 'other-proj' });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.refused).toBe(true);

    // Custom fetch transport (Workers / test) enforces redirect refusal and 1 MiB cap
    const fetchClient = createClaudeMemClient({
      enabled: true,
      workerUrl: 'http://127.0.0.1:37777',
      project: 'search2ai',
      fetch: (async () => new Response('', { status: 302, headers: { Location: 'https://evil.example' } })) as typeof fetch,
    });
    const fetchRedir = await fetchClient.health();
    expect(fetchRedir.ok).toBe(false);
    expect(fetchRedir.refused).toBe(true);

    // Offline worker degrades gracefully
    const offlineClient = createClaudeMemClient({
      enabled: true,
      workerUrl: 'http://127.0.0.1:1',
      project: 'search2ai',
      timeoutMs: 500,
    });
    const off = await offlineClient.health();
    expect(off.ok).toBe(false);
    expect(off.offline).toBe(true);
  });
});
