import type { AgentInstance, AgentStatus } from '@aidash/contracts';
import { AGENT_STATUSES } from '@aidash/contracts';

/** Agent list filters. Kept in the URL hash so a reload restores the same view. */
export interface AgentFilters {
  query: string;
  statuses: readonly AgentStatus[];
  providers: readonly string[];
}

export const EMPTY_AGENT_FILTERS: AgentFilters = { query: '', statuses: [], providers: [] };

/** The display fields the filter bar searches and the values its chips match. */
export interface FilterableAgent {
  name: string;
  project: string;
  model: string;
  status: AgentStatus;
  providers: readonly string[];
}

const HASH_KEYS = { query: 'q', status: 'status', provider: 'provider' } as const;
const FILTER_KEYS: ReadonlySet<string> = new Set(Object.values(HASH_KEYS));
const STATUS_SET: ReadonlySet<string> = new Set(AGENT_STATUSES);

export function isAgentStatus(value: string): value is AgentStatus {
  return STATUS_SET.has(value);
}

/** Observed status wins over the raw source status, matching the chips in the list. */
export function effectiveAgentStatus(agent: Pick<AgentInstance, 'status' | 'effectiveStatus'>): AgentStatus {
  return agent.effectiveStatus ?? agent.status;
}

function hashParams(hash: string): URLSearchParams {
  return new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
}

/**
 * True when the hash body is a `k=v` parameter list. A bare fragment such as
 * `#main-content` or a route fragment is not ours to rewrite into `key=`.
 */
function isParameterHash(hash: string): boolean {
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  return body.split('&').every((part) => part === '' || part.includes('='));
}

/** True when a `k` or `k=v` fragment part is a key the filter bar owns. */
function isFilterPart(part: string): boolean {
  const separator = part.indexOf('=');
  const key = separator === -1 ? part : part.slice(0, separator);
  return FILTER_KEYS.has(key);
}

function splitList(raw: string | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const values: string[] = [];
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (value && !seen.has(value)) {
      seen.add(value);
      values.push(value);
    }
  }
  return values;
}

/** Reads the filter state from a URL hash; unknown or invalid values are ignored. */
export function parseAgentFilters(hash: string): AgentFilters {
  const params = hashParams(hash);
  const query = (params.get(HASH_KEYS.query) ?? '').trim();
  const statuses = splitList(params.get(HASH_KEYS.status)).filter(isAgentStatus);
  const providers = splitList(params.get(HASH_KEYS.provider));
  if (!query && statuses.length === 0 && providers.length === 0) return EMPTY_AGENT_FILTERS;
  return { query, statuses, providers };
}

/**
 * Serializes the filters into a URL hash. Keys the filter bar does not own are kept
 * from `baseHash`, so another hash consumer on the same route is not overwritten.
 */
export function serializeAgentFilters(filters: AgentFilters, baseHash = ''): string {
  const query = filters.query.trim();
  const own = new URLSearchParams();
  if (query) own.set(HASH_KEYS.query, query);
  if (filters.statuses.length > 0) own.set(HASH_KEYS.status, filters.statuses.join(','));
  if (filters.providers.length > 0) own.set(HASH_KEYS.provider, filters.providers.join(','));

  if (!isParameterHash(baseHash)) {
    // Rebuild the fragment from its non-filter prefix so a bare fragment such as
    // `#main-content` is kept once and repeated writes replace its filter pairs.
    const body = baseHash.startsWith('#') ? baseHash.slice(1) : baseHash;
    const prefix = body.split('&').filter((part) => part !== '' && !isFilterPart(part)).join('&');
    const fragment = [prefix, own.toString()].filter(Boolean).join('&');
    return fragment ? `#${fragment}` : '';
  }

  const params = hashParams(baseHash);
  params.delete(HASH_KEYS.query);
  params.delete(HASH_KEYS.status);
  params.delete(HASH_KEYS.provider);
  for (const [key, value] of own) params.set(key, value);

  const serialized = params.toString();
  return serialized ? `#${serialized}` : '';
}

export function hasAgentFilters(filters: AgentFilters): boolean {
  return filters.query.trim().length > 0 || filters.statuses.length > 0 || filters.providers.length > 0;
}

export function agentSearchText(agent: Pick<FilterableAgent, 'name' | 'project' | 'model'>): string {
  return [agent.name, agent.project, agent.model].join('\n').toLowerCase();
}

export function matchesAgentFilters(agent: FilterableAgent, filters: AgentFilters): boolean {
  const query = filters.query.trim().toLowerCase();
  if (query && !agentSearchText(agent).includes(query)) return false;
  if (filters.statuses.length > 0 && !filters.statuses.includes(agent.status)) return false;
  if (filters.providers.length > 0 &&
      !agent.providers.some((provider) => filters.providers.includes(provider))) return false;
  return true;
}

export function toggleFilterValue<T>(values: readonly T[], value: T): T[] {
  return values.includes(value)
    ? values.filter((candidate) => candidate !== value)
    : [...values, value];
}

/** Distinct providers in the current list, sorted for stable chip order. */
export function providerOptions(agents: readonly Pick<FilterableAgent, 'providers'>[]): string[] {
  const providers = new Set<string>();
  for (const agent of agents) {
    for (const provider of agent.providers) if (provider) providers.add(provider);
  }
  return [...providers].sort((left, right) => left.localeCompare(right));
}

/** True when a key press belongs to a text field, so the "/" shortcut stays out of it. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const candidate = target as { tagName?: unknown; isContentEditable?: unknown };
  const tag = typeof candidate.tagName === 'string' ? candidate.tagName.toLowerCase() : '';
  return tag === 'input' || tag === 'textarea' || tag === 'select' || candidate.isContentEditable === true;
}

export function readAgentFiltersFromLocation(): AgentFilters {
  if (typeof window === 'undefined') return EMPTY_AGENT_FILTERS;
  return parseAgentFilters(window.location.hash);
}

export function writeAgentFiltersToLocation(filters: AgentFilters): void {
  if (typeof window === 'undefined') return;
  const hash = serializeAgentFilters(filters, window.location.hash);
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${hash}`);
}
