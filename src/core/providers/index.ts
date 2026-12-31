/**
 * provider 注册表: 新增一家后端只需实现 SearchProvider 并在此登记。
 */
import { createParallel, type ParallelOptions } from './parallel.ts';
import { createBrave, type BraveOptions } from './brave.ts';
import { createAutom, type AutomOptions } from './autom.ts';
import { createCloro, type CloroOptions } from './cloro.ts';
import { createContext, type ContextOptions } from './context.ts';
import { createExa, type ExaOptions } from './exa.ts';
import { createFirecrawl, type FirecrawlOptions } from './firecrawl.ts';
import { createGoogle, type GoogleOptions } from './google.ts';
import { createJina, type JinaOptions } from './jina.ts';
import { createKeenable, type KeenableOptions } from './keenable.ts';
import { createMonid, type MonidOptions } from './monid.ts';
import { createNestdaddy, type NestdaddyOptions } from './nestdaddy.ts';
import { createOlostep, type OlostepOptions } from './olostep.ts';
import { createOutcrawl, type OutcrawlOptions } from './outcrawl.ts';
import { createSearch1api, type Search1apiOptions } from './search1api.ts';
import { createSearchapi, type SearchapiOptions } from './searchapi.ts';
import { createSearxng, type SearxngOptions } from './searxng.ts';
import { createSerpBase, type SerpBaseOptions } from './serpbase.ts';
import { createSerpapi, type SerpapiOptions } from './serpapi.ts';
import { createSerper, type SerperOptions } from './serper.ts';
import { createSofya, type SofyaOptions } from './sofya.ts';
import { createSpecstream, type SpecstreamOptions } from './specstream.ts';
import { createTavily, type TavilyOptions } from './tavily.ts';
import { createTinyfish, type TinyfishOptions } from './tinyfish.ts';
import type { Operation, ProviderInfo, SearchProvider } from '../types.ts';

export interface ProviderOptionsMap {
  parallel: ParallelOptions;
  search1api: Search1apiOptions;
  tavily: TavilyOptions;
  brave: BraveOptions;
  exa: ExaOptions;
  context: ContextOptions;
  serper: SerperOptions;
  serpapi: SerpapiOptions;
  google: GoogleOptions;
  searxng: SearxngOptions;
  jina: JinaOptions;
  firecrawl: FirecrawlOptions;
  outcrawl: OutcrawlOptions;
  cloro: CloroOptions;
  autom: AutomOptions;
  keenable: KeenableOptions;
  specstream: SpecstreamOptions;
  sofya: SofyaOptions;
  monid: MonidOptions;
  nestdaddy: NestdaddyOptions;
  tinyfish: TinyfishOptions;
  searchapi: SearchapiOptions;
  olostep: OlostepOptions;
  serpbase: SerpBaseOptions;
}

export type ProviderName = keyof ProviderOptionsMap;

type Factories = { [K in ProviderName]: (opts: ProviderOptionsMap[K]) => SearchProvider };

export const providerFactories: Factories = {
  parallel: createParallel,
  search1api: createSearch1api,
  tavily: createTavily,
  brave: createBrave,
  exa: createExa,
  context: createContext,
  serper: createSerper,
  serpapi: createSerpapi,
  google: createGoogle,
  searxng: createSearxng,
  jina: createJina,
  firecrawl: createFirecrawl,
  outcrawl: createOutcrawl,
  cloro: createCloro,
  autom: createAutom,
  keenable: createKeenable,
  specstream: createSpecstream,
  sofya: createSofya,
  monid: createMonid,
  nestdaddy: createNestdaddy,
  tinyfish: createTinyfish,
  searchapi: createSearchapi,
  olostep: createOlostep,
  serpbase: createSerpBase,
};

/** 未显式指定链时的默认优先级(只取已配置的) */
export const defaultPriority: ProviderName[] = [
  'search1api',
  'tavily',
  'brave',
  'exa',
  'serper',
  'serpapi',
  'google',
  'searxng',
  'outcrawl',
  'cloro',
  'autom',
  'keenable',
  'specstream',
  'sofya',
  'nestdaddy',
  'tinyfish',
  'searchapi',
  'olostep',
  'jina',
  'firecrawl',
  'parallel',
  'monid',
  'context',
  'serpbase',
];

export function isProviderName(name: string): name is ProviderName {
  return Object.prototype.hasOwnProperty.call(providerFactories, name);
}

export function createProvider<K extends ProviderName>(name: K, opts: ProviderOptionsMap[K]): SearchProvider {
  return providerFactories[name](opts);
}

export function capabilitiesOf(p: SearchProvider): Operation[] {
  const caps: Operation[] = [];
  if (p.search) caps.push('search');
  if (p.news) caps.push('news');
  if (p.crawl) caps.push('crawl');
  return caps;
}

export function describeProvider(p: SearchProvider): ProviderInfo {
  return { name: p.name, capabilities: capabilitiesOf(p) };
}

export type {
  ParallelOptions,
  BraveOptions,
  ExaOptions,
  AutomOptions,
  CloroOptions,
  ContextOptions,
  FirecrawlOptions,
  GoogleOptions,
  JinaOptions,
  KeenableOptions,
  MonidOptions,
  NestdaddyOptions,
  TinyfishOptions,
  OlostepOptions,
  OutcrawlOptions,
  Search1apiOptions,
  SearchapiOptions,
  SearxngOptions,
  SerpBaseOptions,
  SerpapiOptions,
  SerperOptions,
  SofyaOptions,
  SpecstreamOptions,
  TavilyOptions,
};
export { createAutom, createBrave, createCloro, createContext, createExa, createFirecrawl, createGoogle, createJina, createKeenable, createMonid, createNestdaddy, createOutcrawl, createParallel, createSearch1api, createSearchapi, createSearxng, createSerpBase, createSerpapi, createSerper, createSofya, createSpecstream, createTavily, createTinyfish, createOlostep };
