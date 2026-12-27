/**
 * Opt-in, disabled-by-default Claude-Mem (:37777) worker bridge for search2ai.
 * Zero startup work and zero network requests when disabled.
 */
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

export const CLAUDE_MEM_DEFAULT_WORKER_URL = 'http://127.0.0.1:37777';
export const CLAUDE_MEM_USER_AGENT = 'claude-mem-search2ai/0.1.0';
export const CLAUDE_MEM_MAX_RESPONSE_BYTES = 1_048_576; // 1 MiB
export const CLAUDE_MEM_DEFAULT_TIMEOUT_MS = 5_000;
export const CLAUDE_MEM_SEMANTIC_MIN_CHARS = 20;
export const CLAUDE_MEM_DEFAULT_MAX_SCAN_CHARS = 200_000;
export const CLAUDE_MEM_DEFAULT_MAX_SCAN_OPS = 400_000;
export const CLAUDE_MEM_DEFAULT_MAX_SCAN_PASSES = 4;
export const CLAUDE_MEM_MCP_COMMAND = 'npx -y claude-mem@17.18.1 mcp';
export const CLAUDE_MEM_HOSTED_MCP_URL = 'https://cmem.ai/api/mcp';

export type ClaudeMemEnv = Record<string, string | undefined>;

export interface ClaudeMemConfig {
  enabled?: boolean;
  workerUrl?: string;
  /** Alias for workerUrl */
  baseUrl?: string;
  project?: string;
  token?: string;
  getToken?: () => string | undefined;
  allowSave?: boolean;
  allowRemote?: boolean;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetch?: typeof fetch;
  env?: ClaudeMemEnv;
}

export interface ClaudeMemRecord {
  id?: string | number;
  project?: string;
  title?: string;
  text?: string;
  content?: string;
  narrative?: string;
  obs_type?: string;
  type?: string;
  created_at?: string;
  [key: string]: unknown;
}

export interface ClaudeMemSearchData {
  context?: string;
  count?: number;
  observations: ClaudeMemRecord[];
  sessions: ClaudeMemRecord[];
  prompts: ClaudeMemRecord[];
  totalResults: number;
  usedSemantic: boolean;
}

export interface ClaudeMemTimelineData {
  observationIds: Array<string | number>;
  observations: ClaudeMemRecord[];
  items: ClaudeMemRecord[];
  raw: unknown;
}

export interface ClaudeMemResponse<T> {
  ok: boolean;
  offline: boolean;
  status?: number;
  disabled?: boolean;
  skipped?: boolean;
  refused?: boolean;
  truncated?: boolean;
  saved?: boolean;
  data?: T;
  error?: string;
}

export interface ClaudeMemRecallResult {
  ok: boolean;
  offline: boolean;
  disabled?: boolean;
  usedSemantic: boolean;
  context?: string;
  count?: number;
  search: ClaudeMemSearchData;
  observationIds: Array<string | number>;
  observations: ClaudeMemRecord[];
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assertNoControlChars(value: string, field: string): string {
  if (hasControlChars(value)) {
    throw new Error(`${field} contains invalid control or newline characters`);
  }
  return value;
}

function isIpv4Loopback(host: string): boolean {
  if (isIP(host) !== 4) return false;
  return host.startsWith('127.');
}

export function isLoopbackHostname(rawHost: string): boolean {
  const host =
    rawHost.startsWith('[') && rawHost.endsWith(']')
      ? rawHost.slice(1, -1).toLowerCase()
      : rawHost.toLowerCase();

  if (host === 'localhost' || host === 'localhost.') return true;
  if (isIpv4Loopback(host)) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;

  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length);
    if (isIpv4Loopback(mapped)) return true;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const firstOctet = (hi >> 8) & 0xff;
      return firstOctet === 127;
    }
  }
  return false;
}

export function validateWorkerUrl(rawUrl: string, allowRemote = false, hasToken = false): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('claude-mem worker URL must be a non-empty string');
  }
  assertNoControlChars(rawUrl, 'worker URL');

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid claude-mem worker URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported claude-mem URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('claude-mem worker URL must not embed userinfo credentials');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('claude-mem worker URL must not include query or fragment');
  }
  if (!parsed.hostname) {
    throw new Error('claude-mem worker URL must include a hostname');
  }

  const loopback = isLoopbackHostname(parsed.hostname);
  if (!loopback) {
    if (!allowRemote) {
      throw new Error(`Refusing non-loopback claude-mem worker URL "${parsed.hostname}" without allowRemote=true`);
    }
    if (parsed.protocol !== 'https:') {
      throw new Error(
        hasToken
          ? 'Credentialed remote claude-mem worker URLs must use https://'
          : 'Remote claude-mem worker URLs must use https://'
      );
    }
  }

  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host}${pathname}`;
}

export function validateProject(project: unknown, field = 'project'): string {
  if (typeof project !== 'string') {
    throw new Error(`${field} must be a non-empty string`);
  }
  assertNoControlChars(project, field);
  const trimmed = project.trim();
  if (!trimmed) {
    throw new Error(`${field} must not be empty or whitespace`);
  }
  return trimmed;
}

export function resolveEffectiveProject(
  requestedProject?: string,
  configuredProject?: string,
  envProject?: string
): string {
  if (envProject !== undefined) {
    const locked = validateProject(envProject, 'CLAUDE_MEM_PROJECT');
    if (configuredProject !== undefined) {
      const cfg = validateProject(configuredProject, 'project');
      if (cfg !== locked) {
        throw new Error(`Project mismatch: configured "${cfg}" does not match CLAUDE_MEM_PROJECT "${locked}"`);
      }
    }
    if (requestedProject !== undefined) {
      const req = validateProject(requestedProject, 'project');
      if (req !== locked) {
        throw new Error(`Project mismatch: requested "${req}" does not match locked "${locked}"`);
      }
    }
    return locked;
  }

  if (configuredProject !== undefined) {
    const locked = validateProject(configuredProject, 'project');
    if (requestedProject !== undefined) {
      const req = validateProject(requestedProject, 'project');
      if (req !== locked) {
        throw new Error(`Project mismatch: requested "${req}" does not match configured "${locked}"`);
      }
    }
    return locked;
  }

  if (requestedProject !== undefined) {
    return validateProject(requestedProject, 'project');
  }

  throw new Error('claude-mem requires a non-empty configured project');
}

function isTagBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f';
}

function appendFrameTail(frameTails: string[], chunk: string): void {
  const combined = frameTails[frameTails.length - 1] + chunk;
  frameTails[frameTails.length - 1] = combined.length > 16 ? combined.slice(-16) : combined;
}

function popFrameTailBackToLt(frameTails: string[]): string {
  const top = frameTails[frameTails.length - 1];
  const idx = top.lastIndexOf('<');
  if (idx === -1) return '';
  frameTails[frameTails.length - 1] = top.slice(0, idx);
  return top.slice(idx);
}

const RESIDUAL_PRIVATE_TAG_RE = /<\/?private(?=[>\s/]|$)/i;

function scrubPrivateSinglePass(
  input: string,
  maxOps: number
): { text: string; truncated: boolean; failed: boolean; opsUsed: number } {
  const n = input.length;
  const out: string[] = [];
  const frameTails: string[] = [];
  const frameReconstructed: boolean[] = [];
  let pending = '';
  let reconstructedLen = 0;
  let pos = 0;
  let ops = 0;

  const virtualLen = () => pending.length + (n - pos);
  const charAtVirtual = (idx: number): string =>
    idx < pending.length ? pending[idx] : input[pos + (idx - pending.length)];
  const sliceVirtual = (len: number): string => {
    if (len <= pending.length) return pending.slice(0, len);
    return pending + input.slice(pos, pos + (len - pending.length));
  };
  const consumeVirtual = (count: number): void => {
    if (count <= pending.length) {
      pending = pending.slice(count);
      reconstructedLen = Math.max(0, reconstructedLen - count);
      return;
    }
    const fromInput = count - pending.length;
    pending = '';
    reconstructedLen = 0;
    pos += fromInput;
  };

  while (pos < n || pending.length > 0) {
    if (++ops > maxOps) {
      return { text: '', truncated: true, failed: true, opsUsed: ops };
    }

    if (pending.length > 0) {
      const lt = pending.indexOf('<');
      if (lt === -1) {
        if (frameTails.length === 0) out.push(pending);
        else appendFrameTail(frameTails, pending);
        pending = '';
        reconstructedLen = 0;
        continue;
      }
      if (lt > 0) {
        const prefix = pending.slice(0, lt);
        if (frameTails.length === 0) out.push(prefix);
        else appendFrameTail(frameTails, prefix);
        pending = pending.slice(lt);
        reconstructedLen = Math.max(0, reconstructedLen - lt);
      }
    } else if (input[pos] !== '<') {
      const nextLt = input.indexOf('<', pos);
      const end = nextLt === -1 ? n : nextLt;
      ops += Math.max(0, end - pos - 1);
      if (ops > maxOps) {
        return { text: '', truncated: true, failed: true, opsUsed: ops };
      }
      const chunk = input.slice(pos, end);
      if (frameTails.length === 0) out.push(chunk);
      else appendFrameTail(frameTails, chunk);
      pos = end;
      continue;
    }

    const head = sliceVirtual(10);
    const vLen = virtualLen();
    const tagIsReconstructed = reconstructedLen > 0;

    // Opener: <private ...>
    if (head.length >= 8 && head.slice(0, 8).toLowerCase() === '<private' && isTagBoundary(head[8])) {
      let k = 8;
      let quote: string | null = null;
      let lastNonWs = '';
      let closed = false;
      while (k < vLen) {
        if (++ops > maxOps) {
          return { text: '', truncated: true, failed: true, opsUsed: ops };
        }
        const ch = charAtVirtual(k);
        if (quote !== null) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
          lastNonWs = ch;
        } else if (ch === '>') {
          closed = true;
          break;
        } else if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n' && ch !== '\f') {
          lastNonWs = ch;
        }
        k++;
      }

      if (!closed) {
        // Unclosed <private... fails closed to EOF
        frameTails.push('');
        frameReconstructed.push(tagIsReconstructed);
        pending = '';
        reconstructedLen = 0;
        pos = n;
        break;
      }

      const selfClosing = lastNonWs === '/';
      consumeVirtual(k + 1);
      if (selfClosing) {
        if (frameTails.length > 0) {
          const back = popFrameTailBackToLt(frameTails);
          if (back) {
            pending = back + pending;
            reconstructedLen += back.length;
          }
        }
      } else {
        frameTails.push('');
        frameReconstructed.push(tagIsReconstructed);
      }
      continue;
    }

    // Closer: </private ...>
    if (head.length >= 9 && head.slice(0, 9).toLowerCase() === '</private' && isTagBoundary(head[9])) {
      let k = 9;
      let closed = false;
      while (k < vLen) {
        if (++ops > maxOps) {
          return { text: '', truncated: true, failed: true, opsUsed: ops };
        }
        const ch = charAtVirtual(k);
        if (ch === '>') {
          closed = true;
          break;
        }
        k++;
      }

      if (!closed) {
        // Unclosed stray </private at EOF: strip it cleanly
        pending = '';
        reconstructedLen = 0;
        pos = n;
        break;
      }

      consumeVirtual(k + 1);
      if (frameTails.length > 0) {
        if (tagIsReconstructed && !frameReconstructed[frameReconstructed.length - 1]) {
          // Prevent reconstructed </private> closers from popping an original outer scope
          continue;
        }
        frameTails.pop();
        frameReconstructed.pop();
        if (frameTails.length > 0) {
          const back = popFrameTailBackToLt(frameTails);
          if (back) {
            pending = back + pending;
            reconstructedLen += back.length;
          }
        }
      }
      continue;
    }

    if (frameTails.length === 0) out.push('<');
    else appendFrameTail(frameTails, '<');
    consumeVirtual(1);
  }

  return { text: out.join(''), truncated: false, failed: false, opsUsed: ops };
}

export interface ScrubPrivateOptions {
  maxChars?: number;
  maxOps?: number;
  maxPasses?: number;
}

/**
 * Linear-time quote-aware `<private>` tag scrubber.
 * - Handles nested tags, single/double quoted attributes containing `<` or `>`,
 *   stray `</private>` closers, and unclosed `<private...` openers to EOF.
 * - Prevents reconstructed `</private>` closers from popping original outer scopes.
 * - Fails closed on finite scan-cap truncation or pass exhaustion.
 */
export function scrubPrivateTags(
  input: string,
  opts: ScrubPrivateOptions | number = {}
): { text: string; truncated: boolean; failed: boolean } {
  if (typeof input !== 'string' || input.length === 0) {
    return { text: typeof input === 'string' ? input : '', truncated: false, failed: false };
  }
  const options: ScrubPrivateOptions = typeof opts === 'number' ? { maxOps: opts } : opts;
  const maxChars = options.maxChars ?? CLAUDE_MEM_DEFAULT_MAX_SCAN_CHARS;
  const maxOps = options.maxOps ?? Math.min(CLAUDE_MEM_DEFAULT_MAX_SCAN_OPS, Math.max(8192, input.length * 16));
  const maxPasses = options.maxPasses ?? CLAUDE_MEM_DEFAULT_MAX_SCAN_PASSES;
  if (maxPasses < 1 || maxOps < 1 || maxChars < 1 || input.length > maxChars) {
    return { text: '', truncated: true, failed: true };
  }

  let current = input;
  let remainingOps = maxOps;

  for (let pass = 0; pass < maxPasses; pass++) {
    const res = scrubPrivateSinglePass(current, remainingOps);
    if (res.failed) {
      return { text: '', truncated: true, failed: true };
    }
    remainingOps -= res.opsUsed;
    current = res.text;
    if (!RESIDUAL_PRIVATE_TAG_RE.test(current)) {
      return { text: current, truncated: false, failed: false };
    }
    if (remainingOps <= 0) {
      return { text: '', truncated: true, failed: true };
    }
  }

  // Pass exhaustion: fail closed
  return { text: '', truncated: true, failed: true };
}

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;
const BEARER_TOKEN_RE = /\bbearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const API_KEY_PATTERNS: RegExp[] = [
  /(?<![A-Za-z0-9])sk-(?:proj-|ant-[A-Za-z0-9_-]*|svcacct-)?[A-Za-z0-9_-]{8,}(?![A-Za-z0-9])/gi,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{8,}(?![A-Za-z0-9])/gi,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{8,}(?![A-Za-z0-9])/gi,
  /(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{8,}(?![A-Za-z0-9])/gi,
  /(?<![A-Za-z0-9])AKIA[A-Z0-9]{12,}(?![A-Za-z0-9])/gi,
  /(?<![A-Za-z0-9])xox[bpas]-[A-Za-z0-9-]{8,}(?![A-Za-z0-9])/gi,
];

export function tryRedactString(
  input: string,
  opts?: ScrubPrivateOptions | number
): { text: string; truncated: boolean; failed: boolean } {
  const scrubbed = scrubPrivateTags(input, opts);
  if (scrubbed.failed) {
    return { text: '', truncated: scrubbed.truncated, failed: true };
  }
  let out = scrubbed.text.replace(PEM_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]');
  out = out.replace(BEARER_TOKEN_RE, 'Bearer [REDACTED]');
  for (const re of API_KEY_PATTERNS) {
    out = out.replace(re, '[REDACTED_KEY]');
  }
  return { text: out, truncated: false, failed: false };
}

export function redactString(input: string): string {
  return tryRedactString(input).text;
}

export function tryRedactSecrets<T>(
  value: T,
  opts?: ScrubPrivateOptions | number,
  depth = 0,
  seen = new WeakSet<object>(),
  budget = { remainingChars: typeof opts === 'object' && opts?.maxChars !== undefined ? opts.maxChars : CLAUDE_MEM_DEFAULT_MAX_SCAN_CHARS }
): { value: T; truncated: boolean; failed: boolean } {
  if (depth > 32) {
    return { value: '[REDACTED_DEPTH_LIMIT]' as unknown as T, truncated: false, failed: false };
  }
  if (typeof value === 'string') {
    budget.remainingChars -= value.length;
    if (budget.remainingChars < 0) {
      return { value: '' as unknown as T, truncated: true, failed: true };
    }
    const res = tryRedactString(value, opts);
    return { value: res.text as unknown as T, truncated: res.truncated, failed: res.failed };
  }
  if (value === null || typeof value !== 'object') {
    return { value, truncated: false, failed: false };
  }
  if (seen.has(value as object)) {
    return { value: '[Circular]' as unknown as T, truncated: false, failed: false };
  }
  seen.add(value as object);

  if (Array.isArray(value)) {
    const arr: unknown[] = [];
    for (const item of value) {
      const itemRes = tryRedactSecrets(item, opts, depth + 1, seen, budget);
      if (itemRes.failed) return { value: [] as unknown as T, truncated: itemRes.truncated, failed: true };
      arr.push(itemRes.value);
    }
    return { value: arr as unknown as T, truncated: false, failed: false };
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    budget.remainingChars -= k.length;
    if (budget.remainingChars < 0) {
      return { value: {} as T, truncated: true, failed: true };
    }
    const cleanKey = tryRedactString(k, opts);
    if (cleanKey.failed) return { value: {} as T, truncated: cleanKey.truncated, failed: true };
    const cleanVal = tryRedactSecrets(v, opts, depth + 1, seen, budget);
    if (cleanVal.failed) return { value: {} as T, truncated: cleanVal.truncated, failed: true };
    out[cleanKey.text] = cleanVal.value;
  }
  return { value: out as T, truncated: false, failed: false };
}

export function redactSecrets<T>(value: T): T {
  const res = tryRedactSecrets(value);
  return res.failed ? ({} as T) : res.value;
}

export function filterRowsByProject<T>(rows: readonly T[], expectedProject: string): T[] {
  const out: T[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    if (typeof row.project === 'string' && row.project === expectedProject) {
      out.push(row as T);
    }
  }
  return out;
}

const USER_PROMPT_LINE_RE = /^(?:#{1,6}\s*)?User Prompt #\d+\b/i;
// Structural timeline ID positions only (markdown table col, heading/bullet prefix, bracketed prefix)
const STRUCTURAL_OBS_ID_RE = /^(?:\|\s*|[-*]\s+|#{1,6}\s+)?\[?#(\d+)\]?(?=\s*(?:\||:|—|-|$))/;

export function extractTimelineObservationIds(
  payload: unknown,
  expectedProject: string
): ClaudeMemTimelineData {
  const ids: Array<string | number> = [];
  const seen = new Set<string>();
  const excludedIds = new Set<string>();
  const observations: ClaudeMemRecord[] = [];
  const items: ClaudeMemRecord[] = [];

  const markExcluded = (id: unknown) => {
    if (typeof id === 'number' && Number.isFinite(id)) {
      excludedIds.add(String(id));
    } else if (typeof id === 'string' && id.trim() !== '') {
      excludedIds.add(id.trim());
    }
  };

  const pushId = (id: unknown) => {
    if (typeof id === 'number' && Number.isFinite(id)) {
      const key = String(id);
      if (!excludedIds.has(key) && !seen.has(key)) {
        seen.add(key);
        ids.push(id);
      }
    } else if (typeof id === 'string' && id.trim() !== '') {
      const trimmed = id.trim();
      if (!excludedIds.has(trimmed) && !seen.has(trimmed)) {
        seen.add(trimmed);
        ids.push(trimmed);
      }
    }
  };

  const collectStructured = (rows: readonly unknown[], target: ClaudeMemRecord[]) => {
    for (const row of rows) {
      if (!isRecord(row)) continue;
      if (typeof row.project !== 'string' || row.project !== expectedProject) {
        markExcluded(row.id);
        continue;
      }
      if (typeof row.title === 'string' && USER_PROMPT_LINE_RE.test(row.title.trim())) continue;
      if (typeof row.type === 'string' && row.type.toLowerCase() === 'user_prompt') continue;
      target.push(row as ClaudeMemRecord);
      pushId(row.id);
    }
  };

  const inspectText = (text: string) => {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || USER_PROMPT_LINE_RE.test(trimmed)) continue;
      const m = STRUCTURAL_OBS_ID_RE.exec(trimmed);
      if (m) {
        const num = Number(m[1]);
        if (Number.isFinite(num)) pushId(num);
      }
    }
  };

  if (Array.isArray(payload)) {
    collectStructured(payload, observations);
    return { observationIds: ids, observations, items, raw: payload };
  }

  if (!isRecord(payload)) {
    if (typeof payload === 'string') inspectText(payload);
    return { observationIds: ids, observations, items, raw: payload };
  }

  if (Array.isArray(payload.observations)) {
    collectStructured(payload.observations, observations);
  }
  if (Array.isArray(payload.items)) {
    collectStructured(payload.items, items);
  }

  if (Array.isArray(payload.content)) {
    for (const block of payload.content) {
      if (!isRecord(block) || typeof block.text !== 'string') continue;
      if (typeof block.project === 'string' && block.project !== expectedProject) continue;
      inspectText(block.text);
    }
  }

  if (typeof payload.text === 'string') {
    if (typeof payload.project !== 'string' || payload.project === expectedProject) {
      inspectText(payload.text);
    }
  }

  return { observationIds: ids, observations, items, raw: payload };
}

function normalizeRecord(row: ClaudeMemRecord): ClaudeMemRecord {
  // Preserve distinct obs_type vs type fields without conflating them
  return { ...row };
}

function normalizeSearchData(payload: unknown, expectedProject: string, usedSemantic: boolean): ClaudeMemSearchData {
  if (Array.isArray(payload)) {
    const observations = filterRowsByProject(payload, expectedProject).map(normalizeRecord);
    return {
      observations,
      sessions: [],
      prompts: [],
      totalResults: observations.length,
      usedSemantic,
    };
  }
  if (!isRecord(payload)) {
    return { observations: [], sessions: [], prompts: [], totalResults: 0, usedSemantic };
  }

  const rawObs = Array.isArray(payload.observations)
    ? payload.observations
    : Array.isArray(payload.results)
      ? payload.results
      : [];
  const rawSessions = Array.isArray(payload.sessions) ? payload.sessions : [];
  const rawPrompts = Array.isArray(payload.prompts) ? payload.prompts : [];

  const observations = filterRowsByProject(rawObs, expectedProject).map(normalizeRecord);
  const sessions = filterRowsByProject(rawSessions, expectedProject).map(normalizeRecord);
  const prompts = filterRowsByProject(rawPrompts, expectedProject).map(normalizeRecord);

  const context = typeof payload.context === 'string' ? payload.context : undefined;
  const count = typeof payload.count === 'number' && Number.isFinite(payload.count) ? payload.count : undefined;
  const structuredTotal = observations.length + sessions.length + prompts.length;
  const totalResults = structuredTotal > 0 ? structuredTotal : count ?? 0;

  return {
    ...(context !== undefined ? { context } : {}),
    ...(count !== undefined ? { count } : {}),
    observations,
    sessions,
    prompts,
    totalResults,
    usedSemantic,
  };
}

function safeJsonParse(raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function parseBoolEnv(v: string | undefined): boolean {
  if (!v) return false;
  return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
}

export function claudeMemConfigFromEnv(env: ClaudeMemEnv = process.env): ClaudeMemConfig {
  const enabled = parseBoolEnv(env.CLAUDE_MEM_ENABLED);
  const workerUrl = env.CLAUDE_MEM_URL?.trim() || CLAUDE_MEM_DEFAULT_WORKER_URL;
  const project = env.CLAUDE_MEM_PROJECT;
  const token = env.CLAUDE_MEM_TOKEN;
  const allowSave = parseBoolEnv(env.CLAUDE_MEM_ALLOW_SAVE);
  const allowRemote = parseBoolEnv(env.CLAUDE_MEM_ALLOW_REMOTE);
  const timeoutRaw = env.CLAUDE_MEM_TIMEOUT_MS ? Number(env.CLAUDE_MEM_TIMEOUT_MS) : undefined;
  const timeoutMs = timeoutRaw && Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : undefined;
  return {
    enabled,
    workerUrl,
    ...(project !== undefined ? { project } : {}),
    ...(token !== undefined ? { token } : {}),
    allowSave,
    allowRemote,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    env,
  };
}

export class ClaudeMemClient {
  readonly config: ClaudeMemConfig;

  constructor(config: ClaudeMemConfig = {}) {
    // Store reference to config so per-request revalidation catches post-init mutations.
    this.config = config;
  }

  get enabled(): boolean {
    return this.config.enabled === true;
  }

  get allowSave(): boolean {
    return this.config.allowSave === true;
  }

  private resolveLiveToken(): string | undefined {
    const raw =
      typeof this.config.getToken === 'function'
        ? this.config.getToken()
        : this.config.token !== undefined
          ? this.config.token
          : this.config.env?.CLAUDE_MEM_TOKEN;
    if (raw === undefined) return undefined;
    assertNoControlChars(raw, 'token');
    const trimmed = raw.trim();
    return trimmed ? trimmed : undefined;
  }

  private resolveLiveBaseUrl(hasToken: boolean): string {
    const rawUrl = this.config.workerUrl ?? this.config.baseUrl ?? CLAUDE_MEM_DEFAULT_WORKER_URL;
    return validateWorkerUrl(rawUrl, this.config.allowRemote === true, hasToken);
  }

  private resolveLiveProject(requestedProject?: string): string {
    return resolveEffectiveProject(requestedProject, this.config.project, this.config.env?.CLAUDE_MEM_PROJECT);
  }

  private maxResponseBytes(): number {
    const configured = this.config.maxResponseBytes ?? CLAUDE_MEM_MAX_RESPONSE_BYTES;
    if (!Number.isFinite(configured) || configured <= 0) return CLAUDE_MEM_MAX_RESPONSE_BYTES;
    return Math.min(Math.floor(configured), CLAUDE_MEM_MAX_RESPONSE_BYTES);
  }

  private timeoutMs(): number {
    const configured = this.config.timeoutMs ?? CLAUDE_MEM_DEFAULT_TIMEOUT_MS;
    return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : CLAUDE_MEM_DEFAULT_TIMEOUT_MS;
  }

  private async requestJson(
    method: 'GET' | 'POST',
    pathAndQuery: string,
    opts: { includeAuth: boolean; body?: unknown }
  ): Promise<ClaudeMemResponse<unknown>> {
    if (!this.enabled) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        refused: true,
        error: 'claude-mem integration is disabled by default',
      };
    }

    let token: string | undefined;
    let baseUrl: string;
    try {
      token = this.resolveLiveToken();
      baseUrl = this.resolveLiveBaseUrl(Boolean(token));
    } catch (err) {
      return {
        ok: false,
        offline: false,
        refused: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    let urlObj: URL;
    try {
      urlObj = new URL(`${baseUrl}${pathAndQuery}`);
    } catch (err) {
      return {
        ok: false,
        offline: false,
        refused: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const bodyText = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const headers: Record<string, string> = {
      'User-Agent': CLAUDE_MEM_USER_AGENT,
      Accept: 'application/json',
    };
    if (bodyText !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(bodyText, 'utf8'));
    }
    if (opts.includeAuth && token) {
      headers['X-Claude-Mem-Token'] = token;
      headers.Authorization = `Bearer ${token}`;
    }

    if (this.config.fetch) {
      return this.requestViaFetch(this.config.fetch, urlObj, method, headers, bodyText);
    }
    return this.requestViaNodeHttp(urlObj, method, headers, bodyText);
  }

  private async requestViaFetch(
    fetchFn: typeof fetch,
    urlObj: URL,
    method: 'GET' | 'POST',
    headers: Record<string, string>,
    bodyText?: string
  ): Promise<ClaudeMemResponse<unknown>> {
    const maxBytes = this.maxResponseBytes();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs());
    try {
      const fetchHeaders = { ...headers };
      delete fetchHeaders['Content-Length'];
      const res = await fetchFn(urlObj.toString(), {
        method,
        headers: fetchHeaders,
        body: bodyText,
        redirect: 'manual',
        signal: controller.signal,
      });

      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        return {
          ok: false,
          offline: false,
          status: res.status,
          refused: true,
          error: `HTTP redirect (${res.status}) refused`,
        };
      }

      const rawCl = res.headers.get('content-length');
      let expectedLength: number | undefined;
      if (rawCl !== null) {
        if (!/^\d+$/.test(rawCl.trim())) {
          return { ok: false, offline: true, status: res.status, error: 'Invalid Content-Length header' };
        }
        expectedLength = Number(rawCl.trim());
        if (!Number.isSafeInteger(expectedLength) || expectedLength > maxBytes) {
          return {
            ok: false,
            offline: false,
            status: res.status,
            refused: true,
            error: `Response Content-Length exceeds ${maxBytes} byte cap`,
          };
        }
      }

      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      if (res.body) {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return {
              ok: false,
              offline: false,
              status: res.status,
              refused: true,
              error: `Response exceeded ${maxBytes} byte cap`,
            };
          }
          chunks.push(value);
        }
      }

      if (expectedLength !== undefined && totalBytes !== expectedLength) {
        return {
          ok: false,
          offline: true,
          status: res.status,
          error: `Incomplete response body (${totalBytes} of ${expectedLength} bytes)`,
        };
      }

      if (res.status < 200 || res.status >= 300) {
        return { ok: false, offline: true, status: res.status, error: `HTTP ${res.status}` };
      }

      const buf = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
      const rawBody = buf.toString('utf8');
      if (!rawBody.trim()) {
        return { ok: true, offline: false, status: res.status, data: null };
      }
      const parsed = safeJsonParse(rawBody);
      if (!parsed.ok) {
        return { ok: false, offline: true, status: res.status, error: `Invalid JSON response: ${parsed.error}` };
      }
      return { ok: true, offline: false, status: res.status, data: parsed.value };
    } catch (err) {
      return {
        ok: false,
        offline: true,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private requestViaNodeHttp(
    urlObj: URL,
    method: 'GET' | 'POST',
    headers: Record<string, string>,
    bodyText?: string
  ): Promise<ClaudeMemResponse<unknown>> {
    const maxBytes = this.maxResponseBytes();
    const timeoutMs = this.timeoutMs();
    const transport = urlObj.protocol === 'https:' ? https : http;

    return new Promise((resolvePromise) => {
      let settled = false;
      const finish = (result: ClaudeMemResponse<unknown>) => {
        if (settled) return;
        settled = true;
        resolvePromise(result);
      };

      const req = transport.request(
        {
          protocol: urlObj.protocol,
          hostname: urlObj.hostname,
          port: urlObj.port || undefined,
          path: `${urlObj.pathname}${urlObj.search}`,
          method,
          headers,
          agent: false,
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode ?? 0;

          if (status >= 300 && status < 400) {
            res.resume();
            finish({
              ok: false,
              offline: false,
              status,
              refused: true,
              error: `HTTP redirect (${status}) refused`,
            });
            return;
          }

          const rawCl = res.headers['content-length'];
          let expectedLength: number | undefined;
          if (rawCl !== undefined) {
            const clStr = Array.isArray(rawCl) ? rawCl[0] : rawCl;
            if (!/^\d+$/.test(clStr.trim())) {
              req.destroy();
              finish({
                ok: false,
                offline: true,
                status,
                error: 'Invalid Content-Length header',
              });
              return;
            }
            expectedLength = Number(clStr.trim());
            if (!Number.isSafeInteger(expectedLength) || expectedLength > maxBytes) {
              req.destroy();
              finish({
                ok: false,
                offline: false,
                status,
                refused: true,
                error: `Response Content-Length exceeds ${maxBytes} byte cap`,
              });
              return;
            }
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;
          let ended = false;

          res.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > maxBytes) {
              req.destroy();
              finish({
                ok: false,
                offline: false,
                status,
                refused: true,
                error: `Response exceeded ${maxBytes} byte cap`,
              });
              return;
            }
            chunks.push(buf);
          });

          res.on('aborted', () => {
            finish({ ok: false, offline: true, status, error: 'Response stream aborted' });
          });

          res.on('close', () => {
            if (!ended || !res.complete) {
              finish({ ok: false, offline: true, status, error: 'Response stream closed before completion' });
            }
          });

          res.on('end', () => {
            ended = true;
            if (!res.complete) {
              finish({ ok: false, offline: true, status, error: 'Incomplete response stream' });
              return;
            }
            if (expectedLength !== undefined && totalBytes !== expectedLength) {
              finish({
                ok: false,
                offline: true,
                status,
                error: `Incomplete response body (${totalBytes} of ${expectedLength} bytes)`,
              });
              return;
            }

            const rawBody = Buffer.concat(chunks).toString('utf8');
            if (status < 200 || status >= 300) {
              finish({ ok: false, offline: true, status, error: `HTTP ${status}` });
              return;
            }

            if (!rawBody.trim()) {
              finish({ ok: true, offline: false, status, data: null });
              return;
            }

            const parsed = safeJsonParse(rawBody);
            if (!parsed.ok) {
              finish({
                ok: false,
                offline: true,
                status,
                error: `Invalid JSON response: ${parsed.error}`,
              });
              return;
            }

            finish({ ok: true, offline: false, status, data: parsed.value });
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error('Request timeout'));
      });

      req.on('error', (err) => {
        finish({
          ok: false,
          offline: true,
          error: err instanceof Error ? err.message : String(err),
        });
      });

      if (bodyText !== undefined) {
        req.write(bodyText);
      }
      req.end();
    });
  }

  async health(): Promise<ClaudeMemResponse<unknown>> {
    // GET /api/health MUST NOT send X-Claude-Mem-Token or Authorization headers
    return this.requestJson('GET', '/api/health', { includeAuth: false });
  }

  async search(params: {
    query: string;
    project?: string;
    obsType?: string;
    kind?: string;
    limit?: number;
    offset?: number;
  }): Promise<ClaudeMemResponse<ClaudeMemSearchData>> {
    if (!this.enabled) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        refused: true,
        error: 'claude-mem integration is disabled by default',
      };
    }

    let project: string;
    try {
      project = this.resolveLiveProject(params.project);
    } catch (err) {
      return { ok: false, offline: false, refused: true, error: err instanceof Error ? err.message : String(err) };
    }

    const trimmed = typeof params.query === 'string' ? params.query.trim() : '';
    if (!trimmed) {
      return {
        ok: true,
        offline: false,
        skipped: true,
        data: { observations: [], sessions: [], prompts: [], totalResults: 0, usedSemantic: false },
      };
    }

    const qs = new URLSearchParams();
    qs.set('format', 'json');
    qs.set('project', project);
    qs.set('query', trimmed);
    if (params.obsType) qs.set('obs_type', params.obsType);
    if (params.kind) qs.set('type', params.kind);
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    if (params.offset !== undefined) qs.set('offset', String(params.offset));

    const res = await this.requestJson('GET', `/api/search?${qs.toString()}`, { includeAuth: true });
    if (!res.ok) {
      return {
        ok: false,
        offline: res.offline,
        ...(res.status !== undefined ? { status: res.status } : {}),
        ...(res.refused ? { refused: true } : {}),
        error: res.error,
      };
    }
    return {
      ok: true,
      offline: false,
      status: res.status,
      data: normalizeSearchData(res.data, project, false),
    };
  }

  async semanticContext(params: {
    query: string;
    project?: string;
    limit?: number;
  }): Promise<ClaudeMemResponse<ClaudeMemSearchData>> {
    if (!this.enabled) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        refused: true,
        error: 'claude-mem integration is disabled by default',
      };
    }

    let project: string;
    try {
      project = this.resolveLiveProject(params.project);
    } catch (err) {
      return { ok: false, offline: false, refused: true, error: err instanceof Error ? err.message : String(err) };
    }

    const trimmed = typeof params.query === 'string' ? params.query.trim() : '';
    if (!trimmed) {
      return {
        ok: true,
        offline: false,
        skipped: true,
        data: { context: '', count: 0, observations: [], sessions: [], prompts: [], totalResults: 0, usedSemantic: false },
      };
    }

    // claude-mem@17.18.1 returns {context: "", count: 0} for <20-char queries; fall back to /api/search?format=json
    if ([...trimmed].length < CLAUDE_MEM_SEMANTIC_MIN_CHARS) {
      return this.search({ query: trimmed, project, limit: params.limit });
    }

    const body: Record<string, unknown> = { q: trimmed, project };
    if (params.limit !== undefined) body.limit = params.limit;

    const res = await this.requestJson('POST', '/api/context/semantic', { includeAuth: true, body });
    if (!res.ok) {
      // Do not bypass security/URL/redirect/size-cap refusals with fallback; only fall back on HTTP/worker errors
      if (res.refused) {
        return {
          ok: false,
          offline: res.offline,
          ...(res.status !== undefined ? { status: res.status } : {}),
          refused: true,
          error: res.error,
        };
      }
      return this.search({ query: trimmed, project, limit: params.limit });
    }

    const data = normalizeSearchData(res.data, project, true);
    return {
      ok: true,
      offline: false,
      status: res.status,
      data,
    };
  }

  async timeline(params: {
    anchor?: string | number;
    query?: string;
    project?: string;
    depthBefore?: number;
    depthAfter?: number;
  }): Promise<ClaudeMemResponse<ClaudeMemTimelineData>> {
    if (!this.enabled) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        refused: true,
        error: 'claude-mem integration is disabled by default',
      };
    }

    let project: string;
    try {
      project = this.resolveLiveProject(params.project);
    } catch (err) {
      return { ok: false, offline: false, refused: true, error: err instanceof Error ? err.message : String(err) };
    }

    const hasAnchor = params.anchor !== undefined && params.anchor !== null && String(params.anchor).trim() !== '';
    const hasQuery = typeof params.query === 'string' && params.query.trim() !== '';
    if (hasAnchor === hasQuery) {
      return {
        ok: false,
        offline: false,
        refused: true,
        error: 'timeline requires exactly one of anchor or query (anchor XOR query)',
      };
    }

    const qs = new URLSearchParams();
    qs.set('project', project);
    if (hasAnchor) qs.set('anchor', String(params.anchor).trim());
    if (hasQuery) qs.set('query', params.query!.trim());
    if (params.depthBefore !== undefined) qs.set('depth_before', String(params.depthBefore));
    if (params.depthAfter !== undefined) qs.set('depth_after', String(params.depthAfter));

    const res = await this.requestJson('GET', `/api/timeline?${qs.toString()}`, { includeAuth: true });
    if (!res.ok) {
      return {
        ok: false,
        offline: res.offline,
        ...(res.status !== undefined ? { status: res.status } : {}),
        ...(res.refused ? { refused: true } : {}),
        error: res.error,
      };
    }

    if (isRecord(res.data) && res.data.isError === true) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        error: 'Timeline request returned isError: true',
      };
    }

    const extracted = extractTimelineObservationIds(res.data, project);
    return {
      ok: true,
      offline: false,
      status: res.status,
      data: extracted,
    };
  }

  async getObservationsBatch(params: {
    ids: Array<string | number>;
    project?: string;
  }): Promise<ClaudeMemResponse<{ observations: ClaudeMemRecord[] }>> {
    if (!this.enabled) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        refused: true,
        error: 'claude-mem integration is disabled by default',
      };
    }

    let project: string;
    try {
      project = this.resolveLiveProject(params.project);
    } catch (err) {
      return { ok: false, offline: false, refused: true, error: err instanceof Error ? err.message : String(err) };
    }

    if (!Array.isArray(params.ids) || params.ids.length === 0) {
      return { ok: true, offline: false, data: { observations: [] } };
    }

    const res = await this.requestJson('POST', '/api/observations/batch', {
      includeAuth: true,
      body: { ids: params.ids, project, countAccess: false },
    });
    if (!res.ok) {
      return {
        ok: false,
        offline: res.offline,
        ...(res.status !== undefined ? { status: res.status } : {}),
        ...(res.refused ? { refused: true } : {}),
        error: res.error,
      };
    }

    const rawList = Array.isArray(res.data)
      ? res.data
      : isRecord(res.data) && Array.isArray(res.data.observations)
        ? res.data.observations
        : [];
    return {
      ok: true,
      offline: false,
      status: res.status,
      data: {
        observations: filterRowsByProject(rawList, project).map(normalizeRecord),
      },
    };
  }

  /**
   * 3-step progressive disclosure recall:
   * 1. semanticContext (>=20 chars) / search (1-19 chars or fallback)
   * 2. timeline (anchor XOR query)
   * 3. getObservationsBatch (countAccess: false)
   */
  async recall(params: {
    query: string;
    project?: string;
    limit?: number;
    depthBefore?: number;
    depthAfter?: number;
  }): Promise<ClaudeMemRecallResult> {
    if (!this.enabled) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        usedSemantic: false,
        search: { observations: [], sessions: [], prompts: [], totalResults: 0, usedSemantic: false },
        observationIds: [],
        observations: [],
        error: 'claude-mem integration is disabled by default',
      };
    }

    const step1 = await this.semanticContext({ query: params.query, project: params.project, limit: params.limit });
    if (!step1.ok || !step1.data) {
      return {
        ok: false,
        offline: step1.offline,
        usedSemantic: false,
        search: { observations: [], sessions: [], prompts: [], totalResults: 0, usedSemantic: false },
        observationIds: [],
        observations: [],
        error: step1.error,
      };
    }

    const searchData = step1.data;
    const firstId = searchData.observations.find((o) => o.id !== undefined)?.id;
    const trimmed = typeof params.query === 'string' ? params.query.trim() : '';
    let observationIds: Array<string | number> = [];

    if (firstId !== undefined) {
      const step2 = await this.timeline({
        anchor: firstId,
        project: params.project,
        depthBefore: params.depthBefore,
        depthAfter: params.depthAfter,
      });
      if (step2.ok && step2.data) {
        observationIds = step2.data.observationIds;
      }
    } else if (trimmed) {
      const step2 = await this.timeline({
        query: trimmed,
        project: params.project,
        depthBefore: params.depthBefore,
        depthAfter: params.depthAfter,
      });
      if (step2.ok && step2.data) {
        observationIds = step2.data.observationIds;
      }
    }

    for (const o of searchData.observations) {
      if (o.id !== undefined && !observationIds.includes(o.id)) {
        observationIds.push(o.id);
      }
    }

    let observations = searchData.observations;
    if (observationIds.length > 0) {
      const step3 = await this.getObservationsBatch({ ids: observationIds, project: params.project });
      if (step3.ok && step3.data) {
        observations = step3.data.observations;
      }
    }

    return {
      ok: true,
      offline: false,
      usedSemantic: searchData.usedSemantic,
      ...(searchData.context !== undefined ? { context: searchData.context } : {}),
      ...(searchData.count !== undefined ? { count: searchData.count } : {}),
      search: searchData,
      observationIds,
      observations,
    };
  }

  async saveMemory(params: {
    text: string;
    title?: string;
    type?: string;
    project?: string;
    metadata?: Record<string, unknown>;
    _scrubOptions?: ScrubPrivateOptions;
  }): Promise<ClaudeMemResponse<unknown>> {
    if (!this.enabled) {
      return {
        ok: false,
        offline: false,
        disabled: true,
        saved: false,
        refused: true,
        error: 'claude-mem integration is disabled by default',
      };
    }

    if (!this.allowSave) {
      return {
        ok: false,
        offline: false,
        saved: false,
        refused: true,
        error: 'Memory save is disabled by default (allowSave=false)',
      };
    }

    let project: string;
    try {
      project = this.resolveLiveProject(params.project);
    } catch (err) {
      return {
        ok: false,
        offline: false,
        saved: false,
        refused: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const textRedacted = tryRedactString(params.text ?? '', params._scrubOptions);
    if (textRedacted.failed) {
      return {
        ok: false,
        offline: false,
        saved: false,
        truncated: textRedacted.truncated,
        refused: true,
        error: 'Refused save: private-tag scrubbing failed closed',
      };
    }

    const cleanText = textRedacted.text.trim();
    if (!cleanText) {
      return {
        ok: false,
        offline: false,
        saved: false,
        refused: true,
        error: 'Refused save: text is empty after redaction',
      };
    }

    const body: Record<string, unknown> = {
      text: cleanText,
      project,
    };
    if (params.title !== undefined) {
      const titleRedacted = tryRedactString(params.title, params._scrubOptions);
      if (titleRedacted.failed) {
        return {
          ok: false,
          offline: false,
          saved: false,
          truncated: titleRedacted.truncated,
          refused: true,
          error: 'Refused save: title private-tag scrubbing failed closed',
        };
      }
      body.title = titleRedacted.text.trim();
    }
    if (params.type !== undefined) {
      body.type = params.type;
    }
    if (params.metadata !== undefined) {
      const metaRedacted = tryRedactSecrets(params.metadata, params._scrubOptions);
      if (metaRedacted.failed) {
        return {
          ok: false,
          offline: false,
          saved: false,
          truncated: metaRedacted.truncated,
          refused: true,
          error: 'Refused save: metadata private-tag scrubbing failed closed',
        };
      }
      body.metadata = metaRedacted.value;
    }

    const res = await this.requestJson('POST', '/api/memory/save', { includeAuth: true, body });
    if (!res.ok) {
      return { ...res, saved: false };
    }

    if (isRecord(res.data) && (res.data.success === false || res.data.saved === false || res.data.ok === false)) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        saved: false,
        refused: true,
        error: 'Worker refused memory save',
        data: res.data,
      };
    }

    return { ...res, saved: true };
  }
}

export function createClaudeMemClient(config: ClaudeMemConfig = {}): ClaudeMemClient {
  return new ClaudeMemClient(config);
}
