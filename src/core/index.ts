/**
 * search2ai/core: 零框架依赖的搜索网关核心。
 *
 * ```ts
 * import { createGateway } from 'search2ai/core';
 * const gateway = createGateway({ providers: { search1api: { apiKey: '...' }, tavily: { apiKey: '...' } } });
 * const { results, provider } = await gateway.search({ query: 'hono cloudflare workers' });
 * ```
 */
export { createGateway, type Gateway, type GatewayRunOptions } from './gateway.ts';
export { configFromEnv, parseList, type GatewayConfig, type Env } from './config.ts';
export { GatewayError, ProviderError, codeFromStatus, toProviderError } from './errors.ts';
export { runChain, type ChainOptions, type ChainResult } from './fallback.ts';
export { MemoryCache, kvCache, type KVLike } from './cache.ts';
export {
  providerFactories,
  defaultPriority,
  createProvider,
  isProviderName,
  capabilitiesOf,
  describeProvider,
  createParallel,
  type ParallelOptions,
  createBrave,
  createExa,
  createAutom,
  createCloro,
  createContext,
  createFirecrawl,
  createGoogle,
  createJina,
  createKeenable,
  createOutcrawl,
  createSearch1api,
  createSearxng,
  createSerpapi,
  createSerper,
  createSofya,
  createTinyfish,
  createSpecstream,
  createTavily,
  type ProviderName,
  type ProviderOptionsMap,
  type BraveOptions,
  type ExaOptions,
  type AutomOptions,
  type CloroOptions,
  type ContextOptions,
  type FirecrawlOptions,
  type GoogleOptions,
  type JinaOptions,
  type KeenableOptions,
  type OutcrawlOptions,
  type Search1apiOptions,
  type SearxngOptions,
  type SerpapiOptions,
  type SerperOptions,
  type SofyaOptions,
  type TinyfishOptions,
  type SpecstreamOptions,
  type TavilyOptions,
} from './providers/index.ts';
export {
  SearchRequestSchema,
  CrawlRequestSchema,
  SearchResponseSchema,
  CrawlResponseSchema,
  SearchResultSchema,
  ProviderWarningSchema,
  ErrorResponseSchema,
  RecencyFilterSchema,
  type SearchRequestInput,
  type CrawlRequestInput,
} from './schema.ts';
export { fetchJson, toIsoDate, cleanText, withSiteFilter } from './http.ts';
export {
  ClaudeMemClient,
  createClaudeMemClient,
  claudeMemConfigFromEnv,
  validateWorkerUrl,
  validateProject,
  resolveEffectiveProject,
  isLoopbackHostname,
  scrubPrivateTags,
  tryRedactString,
  redactString,
  tryRedactSecrets,
  redactSecrets,
  filterRowsByProject,
  extractTimelineObservationIds,
  CLAUDE_MEM_DEFAULT_WORKER_URL,
  CLAUDE_MEM_USER_AGENT,
  CLAUDE_MEM_MAX_RESPONSE_BYTES,
  CLAUDE_MEM_DEFAULT_TIMEOUT_MS,
  CLAUDE_MEM_SEMANTIC_MIN_CHARS,
  CLAUDE_MEM_DEFAULT_MAX_SCAN_CHARS,
  CLAUDE_MEM_DEFAULT_MAX_SCAN_OPS,
  CLAUDE_MEM_DEFAULT_MAX_SCAN_PASSES,
  CLAUDE_MEM_MCP_COMMAND,
  CLAUDE_MEM_HOSTED_MCP_URL,
  type ClaudeMemEnv,
  type ClaudeMemConfig,
  type ClaudeMemRecord,
  type ClaudeMemSearchData,
  type ClaudeMemTimelineData,
  type ClaudeMemResponse,
  type ClaudeMemRecallResult,
  type ScrubPrivateOptions,
} from './claude-mem.ts';
export type * from './types.ts';
export type { ClientProtocol, ProtocolRequest } from './protocol.ts';
