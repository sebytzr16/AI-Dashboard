import type {
  AgentInstance, DashboardSnapshot, Measured, MetricRollup, NormalizedEvent, Project, Quality, Timestamp,
} from '@aidash/contracts';
import type { MetricPoint } from '../../store/metrics';
import { CHART_WINDOW_MS, METRIC_NAMES, seriesKey, windowRate } from '../../store/metrics';
import type { ContextUsage } from '../../store/selectors';
import { contextFromRollup, projectDisplayName } from '../../store/selectors';
import type { ChartTone } from '../../components/charts/palette';

const QUALITY_RANK: Readonly<Record<Quality, number>> = {
  exact: 0, derived: 1, estimated: 2, stale: 3, unavailable: 4,
};

/** Host sentinel for agents whose source never reported a project. */
const UNKNOWN_PROJECT_ID = 'project:unknown';

/** Narrow snapshot source: the totals only need rollups and the active WorkSession. */
export type TotalsSource = Pick<DashboardSnapshot, 'rollups' | 'workSession'>;

/** Upper bound of plotted speed series when the caller does not choose a layout. */
export const MAX_SPEED_SERIES = 6;

/** Chart cells per row and rows for the live speed grid at each layout. */
export const SPEED_GRID_COLUMNS_LANDSCAPE = 4;
export const SPEED_GRID_COLUMNS_PORTRAIT = 2;
export const SPEED_GRID_ROWS = 2;
export const SPEED_WINDOW_MS = CHART_WINDOW_MS;
export const OTHERS_SERIES_ID = '__others__';

const SERIES_TONES: readonly ChartTone[] = ['iris', 'cyan', 'mint', 'amber', 'coral'];

export interface PerformanceFilters {
  provider: string | null;
  model: string | null;
  agentId: string | null;
  projectId: string | null;
}

export const EMPTY_FILTERS: PerformanceFilters = {
  provider: null, model: null, agentId: null, projectId: null,
};

export function worstQuality(left: Quality, right: Quality): Quality {
  return QUALITY_RANK[left] >= QUALITY_RANK[right] ? left : right;
}

export function hasActiveFilters(filters: PerformanceFilters): boolean {
  return filters.provider !== null || filters.model !== null ||
    filters.agentId !== null || filters.projectId !== null;
}

/**
 * One-line summary of the chip filters, e.g. "All providers · All models · All agents
 * · All projects". Active values use the same display labels as the chips; a value
 * without a label (the snapshot changed under the filter) stays generic so a raw id
 * never leaks into the summary.
 */
export function filterSummaryText(
  filters: PerformanceFilters,
  agentLabel: string | null = null,
  projectLabel: string | null = null,
): string {
  return [
    filters.provider ?? 'All providers',
    filters.model ?? 'All models',
    filters.agentId === null ? 'All agents' : agentLabel ?? 'Selected agent',
    filters.projectId === null ? 'All projects' : projectLabel ?? 'Selected project',
  ].join(' · ');
}

export function uniqueSorted(values: readonly (string | null | undefined)[]): string[] {
  const set = new Set<string>();
  for (const value of values) if (value) set.add(value);
  return [...set].sort((left, right) => left.localeCompare(right));
}

/** Applies the global project filter first, then the screen's own chips. */
export function filterAgents(
  agents: readonly AgentInstance[],
  globalProjectId: string | null,
  filters: PerformanceFilters,
): AgentInstance[] {
  return agents.filter((agent) =>
    (globalProjectId === null || agent.projectId === globalProjectId) &&
    (filters.provider === null || agent.provider === filters.provider) &&
    (filters.model === null || agent.model === filters.model) &&
    (filters.agentId === null || agent.id === filters.agentId) &&
    (filters.projectId === null || agent.projectId === filters.projectId));
}

/** Agents still selectable while the global project filter is active. */
export function projectScopedAgents(
  agents: readonly AgentInstance[],
  globalProjectId: string | null,
): AgentInstance[] {
  if (globalProjectId === null) return [...agents];
  return agents.filter((agent) => agent.projectId === globalProjectId);
}

export interface PerfValue {
  value: number | null;
  quality: Quality;
  asOf?: Timestamp;
}

export interface PerfCostValue {
  value: { amount: number; currency: string } | null;
  quality: Quality;
  asOf?: Timestamp;
}

export interface PerfTotals {
  total: PerfValue;
  input: PerfValue;
  output: PerfValue;
  cacheRead: PerfValue;
  cacheWrite: PerfValue;
  rate: PerfValue;
  cost: PerfCostValue;
  errors: PerfValue;
  requests: PerfValue;
}

function fromMeasured(measurement: Measured<number>): PerfValue {
  return {
    value: measurement.value,
    quality: measurement.quality,
    ...(measurement.asOf === undefined ? {} : { asOf: measurement.asOf }),
  };
}

function unknownValue(): PerfValue {
  return { value: null, quality: 'unavailable' };
}

/**
 * Sum a field across rollups. A partial sum is never presented as a total: if any
 * included rollup lacks the value the aggregate is unknown. Multi-rollup sums are
 * marked derived because the host did not report that aggregate directly.
 */
function sumNumbers(
  rollups: readonly MetricRollup[],
  pick: (rollup: MetricRollup) => Measured<number>,
): PerfValue {
  const first = rollups[0];
  if (!first) return unknownValue();
  if (rollups.length === 1) return fromMeasured(pick(first));
  let total = 0;
  let quality: Quality = 'exact';
  for (const rollup of rollups) {
    const measurement = pick(rollup);
    if (measurement.value === null || measurement.quality === 'unavailable') return unknownValue();
    total += measurement.value;
    quality = worstQuality(quality, measurement.quality);
  }
  return { value: total, quality: quality === 'exact' ? 'derived' : quality };
}

function sumCost(rollups: readonly MetricRollup[]): PerfCostValue {
  const first = rollups[0];
  if (!first) return { value: null, quality: 'unavailable' };
  if (rollups.length === 1) {
    const measurement = first.cost;
    return {
      value: measurement.value,
      quality: measurement.quality,
      ...(measurement.asOf === undefined ? {} : { asOf: measurement.asOf }),
    };
  }
  let total = 0;
  let currency: string | null = null;
  let quality: Quality = 'exact';
  for (const rollup of rollups) {
    const measurement = rollup.cost;
    if (measurement.value === null || measurement.quality === 'unavailable') {
      return { value: null, quality: 'unavailable' };
    }
    if (currency !== null && currency !== measurement.value.currency) {
      // Mixed currencies are not comparable; never invent a conversion.
      return { value: null, quality: 'unavailable' };
    }
    currency = measurement.value.currency;
    total += measurement.value.amount;
    quality = worstQuality(quality, measurement.quality);
  }
  return {
    value: currency === null ? null : { amount: total, currency },
    quality: quality === 'exact' ? 'derived' : quality,
  };
}

function totals(rollups: readonly MetricRollup[]): PerfTotals {
  return {
    total: sumNumbers(rollups, (rollup) => rollup.totalTokens),
    input: sumNumbers(rollups, (rollup) => rollup.inputTokens),
    output: sumNumbers(rollups, (rollup) => rollup.outputTokens),
    cacheRead: sumNumbers(rollups, (rollup) => rollup.cacheReadTokens),
    cacheWrite: sumNumbers(rollups, (rollup) => rollup.cacheWriteTokens),
    rate: sumNumbers(rollups, (rollup) => rollup.tokensPerSecond),
    cost: sumCost(rollups),
    errors: sumNumbers(rollups, (rollup) => rollup.errors),
    requests: sumNumbers(rollups, (rollup) => rollup.requests),
  };
}

/**
 * A project rollup is authoritative only when the screen shows exactly that project's
 * agents (global project filter and/or the project chip, no narrower chips). The host
 * already resolves duplicate parent/child usage there, so summing agents would
 * double-count a parent whose usage includes its descendants.
 */
function scopedProjectId(
  agents: readonly AgentInstance[],
  filters: PerformanceFilters,
  globalProjectId: string | null,
): string | null {
  if (filters.provider !== null || filters.model !== null || filters.agentId !== null) return null;
  if (globalProjectId !== null && filters.projectId !== null && filters.projectId !== globalProjectId) {
    return null;
  }
  const projectId = globalProjectId ?? filters.projectId;
  if (projectId === null || agents.length === 0) return null;
  for (const agent of agents) {
    if ((agent.projectId ?? UNKNOWN_PROJECT_ID) !== projectId) return null;
  }
  return projectId;
}

/**
 * One rollup per in-scope agent, or `null` when any agent has no rollup. A missing
 * rollup means that agent's usage is unknown: a partial sum must never be labelled
 * exact (or presented as the total at all).
 */
function completeAgentRollups(
  rollups: readonly MetricRollup[],
  agents: readonly AgentInstance[],
): MetricRollup[] | null {
  const byId = rollupsByAgent(rollups);
  const result: MetricRollup[] = [];
  for (const agent of agents) {
    const rollup = byId.get(agent.id);
    if (!rollup) return null;
    result.push(rollup);
  }
  return result;
}

/**
 * KPI totals for the filtered agents. An unfiltered session uses the host's
 * WorkSession rollup (already reconciled for parent/child attribution); a project
 * scope uses the host's project rollup for the same reason. Narrower filter views
 * sum the matching agent rollups and label the result derived; if any in-scope
 * agent has no rollup every total stays unknown instead of becoming a partial sum.
 */
export function performanceTotals(
  snapshot: TotalsSource,
  agents: readonly AgentInstance[],
  filters: PerformanceFilters,
  globalProjectId: string | null,
): PerfTotals {
  const projectId = scopedProjectId(agents, filters, globalProjectId);
  if (projectId !== null) {
    const projectRollup = snapshot.rollups.find(
      (rollup) => rollup.scope.kind === 'project' && rollup.scope.id === projectId,
    );
    return totals(projectRollup ? [projectRollup] : []);
  }

  const scoped = hasActiveFilters(filters) || globalProjectId !== null;
  const workSessionId = snapshot.workSession?.id ?? null;
  if (!scoped && workSessionId !== null) {
    const sessionRollup = snapshot.rollups.find(
      (rollup) => rollup.scope.kind === 'workSession' && rollup.scope.id === workSessionId,
    );
    if (sessionRollup) return totals([sessionRollup]);
  }
  const agentRollups = completeAgentRollups(snapshot.rollups, agents);
  return totals(agentRollups ?? []);
}

/** A WorkSession-wide cost sample is only valid for the unscoped session view. */
export function costSampleForScope<T>(scoped: boolean, sample: T | null): T | null {
  return scoped ? null : sample;
}

/**
 * Project chip label. The shared selector keeps the same display name as the top-bar
 * project switcher and only falls back to the id for a project missing from the list.
 */
export function projectOptionLabel(
  projectId: string,
  projects: readonly Project[],
  privacyMode: boolean,
): string {
  return projectDisplayName(projectId, projects, privacyMode);
}

export interface ProjectOption {
  value: string;
  label: string;
  /** Raw project id, shown only as the chip tooltip/title outside privacy mode. */
  title?: string;
}

export function projectOption(
  projectId: string,
  projects: readonly Project[],
  privacyMode: boolean,
): ProjectOption {
  return {
    value: projectId,
    label: projectOptionLabel(projectId, projects, privacyMode),
    ...(privacyMode ? {} : { title: projectId }),
  };
}

export interface BreakdownRow {
  label: string;
  value: number;
}

function rollupsByAgent(rollups: readonly MetricRollup[]): ReadonlyMap<string, MetricRollup> {
  return new Map(
    rollups
      .filter((rollup) => rollup.scope.kind === 'agent')
      .map((rollup) => [rollup.scope.id, rollup]),
  );
}

export function breakdownBy(
  agents: readonly AgentInstance[],
  rollups: readonly MetricRollup[],
  attribute: 'provider' | 'model',
): BreakdownRow[] {
  const byId = rollupsByAgent(rollups);
  const totalsByName = new Map<string, number>();
  for (const agent of agents) {
    const value = byId.get(agent.id)?.totalTokens.value;
    if (value === null || value === undefined) continue;
    const name = agent[attribute] ?? 'Unknown';
    totalsByName.set(name, (totalsByName.get(name) ?? 0) + value);
  }
  return [...totalsByName]
    .map(([label, value]) => ({ label, value }))
    .sort((left, right) => right.value - left.value || left.label.localeCompare(right.label));
}

export interface TokenSegment {
  key: 'input' | 'output' | 'cacheRead' | 'cacheWrite';
  label: string;
  value: number | null;
}

export function tokenSegments(totalsValue: PerfTotals): TokenSegment[] {
  return [
    { key: 'input', label: 'Input', value: totalsValue.input.value },
    { key: 'output', label: 'Output', value: totalsValue.output.value },
    { key: 'cacheRead', label: 'Cache read', value: totalsValue.cacheRead.value },
    { key: 'cacheWrite', label: 'Cache write', value: totalsValue.cacheWrite.value },
  ];
}

export interface AgentShare {
  agent: AgentInstance;
  index: number;
  value: number;
}

export function agentTokenShares(
  agents: readonly AgentInstance[],
  rollups: readonly MetricRollup[],
): AgentShare[] {
  const byId = rollupsByAgent(rollups);
  const shares: AgentShare[] = [];
  agents.forEach((agent, index) => {
    const value = byId.get(agent.id)?.totalTokens.value;
    if (value === null || value === undefined || value <= 0) return;
    shares.push({ agent, index, value });
  });
  return shares.sort((left, right) => right.value - left.value);
}

export interface AgentContextRow {
  agent: AgentInstance;
  index: number;
  context: ContextUsage | null;
}

export function contextRows(
  agents: readonly AgentInstance[],
  rollups: readonly MetricRollup[],
): AgentContextRow[] {
  const byId = rollupsByAgent(rollups);
  const rows: AgentContextRow[] = agents.map((agent, index) => ({
    agent,
    index,
    context: contextFromRollup(byId.get(agent.id) ?? null),
  }));
  return rows.sort((left, right) => {
    if (left.context && right.context) return right.context.percent - left.context.percent;
    if (left.context) return -1;
    if (right.context) return 1;
    return left.index - right.index;
  });
}

export interface SpeedSeries {
  id: string;
  label: string;
  points: readonly MetricPoint[];
  latest: number | null;
  tone: ChartTone;
}

export interface SpeedSeriesResult {
  series: SpeedSeries[];
  windowEnd: number;
  foldedCount: number;
  sampleCount: number;
}

function latestFinite(points: readonly MetricPoint[]): number | null {
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const value = points[index]?.v;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

export function lastTenMinutes(points: readonly MetricPoint[], end?: number): MetricPoint[] {
  const last = points[points.length - 1];
  const windowEnd = end ?? (last && Number.isFinite(last.t) ? last.t : Date.now());
  const floor = windowEnd - SPEED_WINDOW_MS;
  return points.filter((point) => point.t >= floor && point.t <= windowEnd);
}

function foldPoints(lists: readonly (readonly MetricPoint[])[]): MetricPoint[] {
  const byTime = new Map<number, number>();
  for (const points of lists) {
    for (const point of points) {
      if (!Number.isFinite(point.v)) continue;
      byTime.set(point.t, (byTime.get(point.t) ?? 0) + point.v);
    }
  }
  return [...byTime]
    .map(([t, v]) => ({ t, v }))
    .sort((left, right) => left.t - right.t);
}

export interface SpeedSeriesOptions {
  /** Hard cap on chart cells, including the folded "Others" series. */
  maxSeries?: number;
  /** Chart columns; when set, the last row is always completely filled. */
  columns?: number;
}

/**
 * One series per agent for the live speed chart. Series are capped at `maxSeries`;
 * the remainder is folded into a single "Others" series so nothing is silently lost.
 * When `columns` is set the visible count is reduced to whole rows, so the grid never
 * shows a half-empty last row (e.g. 5 agents in 4 columns become 3 + Others).
 */
export function speedSeries(
  agents: readonly AgentInstance[],
  seriesIndex: Readonly<Record<string, readonly MetricPoint[]>>,
  nameOf: (agent: AgentInstance, index: number) => string,
  options: SpeedSeriesOptions = {},
): SpeedSeriesResult {
  const candidates = agents.flatMap((agent, index) => {
    const points = seriesIndex[seriesKey('agent', agent.id, METRIC_NAMES.tokensPerSecond)] ?? [];
    if (!points.length) return [];
    return [{ agent, index, points }];
  });

  let windowEnd = 0;
  for (const candidate of candidates) {
    const last = candidate.points[candidate.points.length - 1];
    if (last && Number.isFinite(last.t)) windowEnd = Math.max(windowEnd, last.t);
  }
  if (windowEnd === 0) windowEnd = Date.now();

  const entries = candidates.map((candidate) => {
    const recent = lastTenMinutes(candidate.points, windowEnd);
    return {
      id: candidate.agent.id,
      label: nameOf(candidate.agent, candidate.index),
      points: recent,
      // Mean over the minute: one bucket can hold a whole prompt.
      latest: windowRate(recent, windowEnd).rate,
    };
  });
  entries.sort((left, right) => {
    if (left.latest === null && right.latest === null) return left.label.localeCompare(right.label);
    if (left.latest === null) return 1;
    if (right.latest === null) return -1;
    return right.latest - left.latest || left.label.localeCompare(right.label);
  });

  const cap = Math.max(1, options.maxSeries ?? MAX_SPEED_SERIES);
  const columns = options.columns ?? 0;
  let limit = Math.min(entries.length, cap);
  if (columns > 1 && entries.length > columns) {
    const wholeRows = Math.floor(limit / columns) * columns;
    if (wholeRows >= columns) limit = wholeRows;
  }
  let visible = entries;
  let foldedCount = 0;
  if (entries.length > limit) {
    const keep = limit > 1 ? limit - 1 : 1;
    visible = entries.slice(0, keep);
    const folded = entries.slice(keep);
    foldedCount = folded.length;
    const points = foldPoints(folded.map((entry) => entry.points));
    visible.push({
      id: OTHERS_SERIES_ID,
      label: `Others (${folded.length})`,
      points,
      latest: windowRate(points, windowEnd).rate,
    });
  }

  const series: SpeedSeries[] = visible.map((entry, index) => ({
    ...entry,
    tone: SERIES_TONES[index % SERIES_TONES.length] ?? 'iris',
  }));
  const sampleCount = series.reduce((sum, entry) => sum + entry.points.length, 0);
  return { series, windowEnd, foldedCount, sampleCount };
}

function latestFinitePoint(points: readonly MetricPoint[]): MetricPoint | null {
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const point = points[index];
    if (point && typeof point.v === 'number' && Number.isFinite(point.v)) return point;
  }
  return null;
}

/**
 * Throughput for a filtered scope. Only a complete sum is meaningful: every in-scope
 * agent must have a finite sample in the same recent bucket, otherwise a silent
 * partial sum would present one agent's rate as the whole scope's rate.
 */
export function scopedSeriesRate(
  agents: readonly AgentInstance[],
  seriesIndex: Readonly<Record<string, readonly MetricPoint[]>>,
): PerfValue {
  if (agents.length === 0) return unknownValue();
  const lists = agents.map((agent) => (
    seriesIndex[seriesKey('agent', agent.id, METRIC_NAMES.tokensPerSecond)] ?? []
  ));
  let windowEnd = 0;
  for (const points of lists) {
    const last = points[points.length - 1];
    if (last && Number.isFinite(last.t)) windowEnd = Math.max(windowEnd, last.t);
  }
  if (windowEnd === 0) return unknownValue();
  let bucket: number | null = null;
  let total = 0;
  for (const points of lists) {
    const latest = latestFinitePoint(lastTenMinutes(points, windowEnd));
    if (!latest) return unknownValue();
    if (bucket === null) bucket = latest.t;
    else if (latest.t !== bucket) return unknownValue();
    total += latest.v;
  }
  return { value: total, quality: 'derived' };
}

export type RateMeasurement = 'streaming' | 'average' | 'series' | 'absent';

/** Short badge text; the KPI tiles and the Live speed header are narrow. */
export const RATE_LABEL: Readonly<Record<RateMeasurement, string>> = {
  streaming: 'Streaming measured',
  average: 'Per resp.',
  series: 'Last 1 min',
  absent: 'Absent',
};

/** Full wording for the badge title attribute, so the shortened label stays legible. */
export const RATE_TITLE: Readonly<Record<RateMeasurement, string>> = {
  streaming: 'Streaming measured',
  average: 'Per completed response',
  series: 'Mean over the last minute',
  absent: 'No rate measured',
};

/**
 * True streaming throughput requires exact timing while samples exist. A rate read
 * from a throughput series is a series value, not a completion average; a known rate
 * without separate samples is a per-completion average; no rate is absent.
 */
export function rateMeasurement(rate: PerfValue, hasSamples: boolean, fromSeries = false): RateMeasurement {
  if (rate.value === null) return 'absent';
  if (fromSeries) return 'series';
  return rate.quality === 'exact' && hasSamples ? 'streaming' : 'average';
}

export interface TimingValues {
  firstTokenMs: number[];
  responseDurationMs: number[];
}

/**
 * Timing is read from the agent rollups, which is the only place the host reports
 * response duration. Each rollup keeps the latest completed duration for that agent,
 * so the result is at most one value per agent and never a request-sample
 * distribution. First-token latency stays empty because the host does not emit it;
 * the panel shows an explicit empty state for that metric.
 */
export function timingValues(
  rollups: readonly MetricRollup[],
  agentIds: ReadonlySet<string>,
): TimingValues {
  const values: TimingValues = { firstTokenMs: [], responseDurationMs: [] };
  for (const rollup of rollups) {
    if (rollup.scope.kind !== 'agent' || !agentIds.has(rollup.scope.id)) continue;
    const firstToken = rollup.firstTokenLatencyMs.value;
    if (firstToken !== null && Number.isFinite(firstToken) && firstToken >= 0) {
      values.firstTokenMs.push(firstToken);
    }
    const duration = rollup.responseDurationMs.value;
    if (duration !== null && Number.isFinite(duration) && duration >= 0) {
      values.responseDurationMs.push(duration);
    }
  }
  return values;
}

export interface QuotaRow {
  agent: AgentInstance;
  index: number;
  percent: number;
  quality: Quality;
  note?: string;
  asOf?: Timestamp;
}

export function quotaRows(
  agents: readonly AgentInstance[],
  rollups: readonly MetricRollup[],
): QuotaRow[] {
  const byId = rollupsByAgent(rollups);
  const rows: QuotaRow[] = [];
  agents.forEach((agent, index) => {
    const measurement = byId.get(agent.id)?.quotaUsedPercent;
    if (!measurement || measurement.value === null || measurement.quality === 'unavailable') return;
    rows.push({
      agent,
      index,
      percent: measurement.value,
      quality: measurement.quality,
      ...(measurement.note === undefined ? {} : { note: measurement.note }),
      ...(measurement.asOf === undefined ? {} : { asOf: measurement.asOf }),
    });
  });
  return rows;
}

export interface ResourceRow {
  key: string;
  pid: number | null;
  cpuPercent: number | null;
  ramBytes: number | null;
  gpuPercent: number | null;
  vramBytes: number | null;
  observedTimestamp: Timestamp;
  quality: Quality;
}

/** Resource rows older than this are no longer presented as live. */
export const RESOURCE_MAX_AGE_MS = 5 * 60 * 1000;

function isResourceEvent(event: NormalizedEvent): event is NormalizedEvent<'process.resource'> {
  return event.type === 'process.resource';
}

/**
 * Latest resource sample per process, ranked by observation time so the most
 * recent processes survive the limit. Host-wide samples have no agentId.
 */
export function latestResources(
  events: readonly NormalizedEvent[],
  limit = 4,
  agentIds?: ReadonlySet<string>,
  now = Date.now(),
  maxAgeMs = RESOURCE_MAX_AGE_MS,
): ResourceRow[] {
  const byKey = new Map<string, ResourceRow>();
  for (const event of events) {
    if (!isResourceEvent(event)) continue;
    if (agentIds && event.agentId && !agentIds.has(event.agentId)) continue;
    const observed = Date.parse(event.observedTimestamp);
    if (!Number.isFinite(observed) || now - observed > maxAgeMs) continue;
    const pid = event.payload.pid ?? null;
    const key = pid === null ? 'process:unknown' : `process:${pid}`;
    const previous = byKey.get(key);
    if (previous && Date.parse(previous.observedTimestamp) > observed) continue;
    byKey.set(key, {
      key,
      pid,
      cpuPercent: event.payload.cpuPercent,
      ramBytes: event.payload.ramBytes,
      gpuPercent: event.payload.gpuPercent,
      vramBytes: event.payload.vramBytes,
      observedTimestamp: event.observedTimestamp,
      quality: event.quality,
    });
  }
  return [...byKey.values()]
    .sort((left, right) => Date.parse(right.observedTimestamp) - Date.parse(left.observedTimestamp))
    .slice(0, Math.max(0, limit));
}

const EMPTY_RESOURCE_EVENTS: readonly NormalizedEvent[] = [];
let cachedEvents: readonly NormalizedEvent[] | null = null;
let cachedResourceEvents: readonly NormalizedEvent[] = EMPTY_RESOURCE_EVENTS;

/**
 * Store selector for the resource panel. The filtered array is cached by event
 * batch identity so non-resource events do not force the panel to rebuild; when a
 * batch leaves the resource subset unchanged its previous identity is kept.
 */
export function selectResourceEvents(state: { events: readonly NormalizedEvent[] }): readonly NormalizedEvent[] {
  if (state.events === cachedEvents) return cachedResourceEvents;
  cachedEvents = state.events;
  const filtered = state.events.filter(isResourceEvent);
  const previousLast = cachedResourceEvents[cachedResourceEvents.length - 1];
  const nextLast = filtered[filtered.length - 1];
  if (filtered.length === cachedResourceEvents.length && nextLast === previousLast) {
    return cachedResourceEvents;
  }
  cachedResourceEvents = filtered;
  return cachedResourceEvents;
}

export function historyRetentionOn(
  snapshot: Pick<DashboardSnapshot, 'workSession'> | null,
): boolean {
  return snapshot?.workSession?.retainAnonymousAggregates === true;
}
