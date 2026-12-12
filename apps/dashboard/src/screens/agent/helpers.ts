import type {
  AdapterCapabilities, AgentGroup, AgentInstance, DashboardSnapshot, NormalizedEvent, Quality, Task,
} from '@aidash/contracts';
import type { MetricPoint } from '../../store/metrics';
import { METRIC_NAMES, seriesKey } from '../../store/metrics';
import { contextFromRollup, findRollup } from '../../store/selectors';
import type { ContextUsage } from '../../store/selectors';
import { formatRelativeAge } from '../../components/ui/format';
import { toolWarningOutcome } from '../../lib/toolOutcome';

const EMPTY_POINTS: readonly MetricPoint[] = [];

export type AgentTab = 'overview' | 'task' | 'git' | 'logs' | 'resources' | 'events' | 'chat';

export const AGENT_TABS: readonly { id: AgentTab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'task', label: 'Task' },
  { id: 'git', label: 'Git' },
  { id: 'logs', label: 'Logs' },
  { id: 'resources', label: 'Resources' },
  { id: 'events', label: 'Events' },
  { id: 'chat', label: 'Chat' },
];

export function parseTab(value: string | null): AgentTab {
  const match = AGENT_TABS.find((tab) => tab.id === value);
  return match?.id ?? 'overview';
}

export function readTabFromLocation(): AgentTab {
  if (typeof window === 'undefined') return 'overview';
  try {
    return parseTab(new URLSearchParams(window.location.search).get('tab'));
  } catch {
    return 'overview';
  }
}

/** Tab state stays in the URL query so the view survives a reload, never in the store. */
export function writeTabToLocation(agentId: string, tab: AgentTab): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  url.pathname = `/agents/${encodeURIComponent(agentId)}`;
  if (tab === 'overview') url.searchParams.delete('tab');
  else url.searchParams.set('tab', tab);
  window.history.replaceState(null, '', `${url.pathname}${url.search}`);
}

export function childAgents(snapshot: DashboardSnapshot | null, agentId: string): AgentInstance[] {
  if (!snapshot) return [];
  return snapshot.agents.filter((agent) => agent.parentAgentId === agentId);
}

export function groupMembers(snapshot: DashboardSnapshot | null, group: AgentGroup | null): AgentInstance[] {
  if (!snapshot || !group) return [];
  const byId = new Map(snapshot.agents.map((agent) => [agent.id, agent]));
  return group.agentIds.flatMap((id) => {
    const agent = byId.get(id);
    return agent ? [agent] : [];
  });
}

export function busyCount(agents: readonly AgentInstance[]): number {
  return agents.filter((agent) => {
    const status = agent.effectiveStatus ?? agent.status;
    return status === 'active' || status === 'awaiting_tool' || status === 'awaiting_other_agent';
  }).length;
}

export function contextFor(snapshot: DashboardSnapshot | null, agentId: string): ContextUsage | null {
  return contextFromRollup(findRollup(snapshot, 'agent', agentId));
}

/** "5m ago", or an explicit unknown label instead of "null ago". */
export function ageLabel(timestamp: string | null | undefined): string {
  const age = formatRelativeAge(timestamp);
  return age ? `${age} ago` : 'Time unknown';
}

export function rateFor(
  series: Readonly<Record<string, readonly MetricPoint[]>>,
  agentId: string,
): number | null {
  const points = series[seriesKey('agent', agentId, METRIC_NAMES.tokensPerSecond)] ?? EMPTY_POINTS;
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const value = points[index]?.v;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

/** Context percent over time; only timestamps where both used and capacity were measured. */
export function contextPercentSeries(
  series: Readonly<Record<string, readonly MetricPoint[]>>,
  agentId: string,
): MetricPoint[] {
  const used = series[seriesKey('agent', agentId, METRIC_NAMES.contextUsedTokens)] ?? EMPTY_POINTS;
  const max = series[seriesKey('agent', agentId, METRIC_NAMES.contextMaxTokens)] ?? EMPTY_POINTS;
  const maxByTime = new Map<number, number>();
  for (const point of max) maxByTime.set(point.t, point.v);
  const points: MetricPoint[] = [];
  for (const point of used) {
    const capacity = maxByTime.get(point.t);
    if (capacity === undefined || capacity <= 0 || point.v < 0) continue;
    points.push({ t: point.t, v: Math.min(100, (point.v / capacity) * 100) });
  }
  return points;
}

export function seriesFor(
  series: Readonly<Record<string, readonly MetricPoint[]>>,
  agentId: string,
  metric: string,
): readonly MetricPoint[] {
  if (metric === 'contextPercent') return contextPercentSeries(series, agentId);
  return series[seriesKey('agent', agentId, metric)] ?? EMPTY_POINTS;
}

export const ACTIVITY_METRICS: readonly { id: string; label: string; unit: string }[] = [
  { id: METRIC_NAMES.tokensPerSecond, label: 'Tokens/s', unit: 't/s' },
  { id: METRIC_NAMES.totalTokens, label: 'Total tokens', unit: 'tokens' },
  { id: 'contextPercent', label: 'Context %', unit: '%' },
];

export function toolLabel(
  snapshot: DashboardSnapshot | null,
  agent: AgentInstance,
): string {
  const connection = snapshot?.connections.find((candidate) => candidate.id === agent.connectionId);
  const integration = connection
    ? snapshot?.integrations.find((candidate) => candidate.id === connection.integrationId)
    : undefined;
  return integration?.name ?? connection?.label ?? agent.provider ?? 'Tool';
}

export function capabilityLabel(capabilities: AdapterCapabilities | undefined, key: keyof AdapterCapabilities): string {
  if (!capabilities) return 'Not available for this tool';
  return capabilities[key] ? 'Supported' : 'Not available for this tool';
}

export interface ResourceSample {
  eventId: string;
  at: string;
  cpuPercent: number | null;
  ramBytes: number | null;
  gpuPercent: number | null;
  vramBytes: number | null;
  quality: Quality;
}

export function resourceSamples(
  events: readonly NormalizedEvent[],
  agentId: string,
): ResourceSample[] {
  const samples: ResourceSample[] = [];
  for (const event of events) {
    if (event.type !== 'process.resource' || event.agentId !== agentId) continue;
    samples.push({
      eventId: event.eventId,
      at: event.sourceTimestamp ?? event.observedTimestamp,
      cpuPercent: event.payload.cpuPercent,
      ramBytes: event.payload.ramBytes,
      gpuPercent: event.payload.gpuPercent,
      vramBytes: event.payload.vramBytes,
      quality: event.quality,
    });
  }
  return samples;
}

export function formatBytes(bytes: number | null | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

export type LogLevel = 'INFO' | 'DEBUG' | 'WARN' | 'ERROR';

/** Tool events rendered as log lines: level plus metadata text, never content. */
export function logLevel(type: string): LogLevel {
  if (type === 'tool.failed') return 'ERROR';
  if (type === 'tool.started') return 'DEBUG';
  return 'INFO';
}

export interface ToolLogRow {
  eventId: string;
  at: string;
  level: LogLevel;
  text: string;
}

export function toolLogRows(
  events: readonly NormalizedEvent[],
  agentId: string,
  limit: number,
): ToolLogRow[] {
  const out: ToolLogRow[] = [];
  const ordered = [...events]
    .filter((event) => event.agentId === agentId)
    .sort((left, right) => right.hostSequence - left.hostSequence);
  for (const event of ordered) {
    if (event.type !== 'tool.started' && event.type !== 'tool.completed' && event.type !== 'tool.failed') continue;
    const outcome = toolWarningOutcome(event);
    const level: LogLevel = outcome ? 'WARN' : event.type === 'tool.failed'
      ? 'ERROR'
      : event.severity === 'warning' ? 'WARN' : logLevel(event.type);
    const text = [outcome ? `${event.payload.tool} ${outcome}` : event.payload.tool, event.payload.summary]
      .filter((part): part is string => Boolean(part))
      .join(' · ');
    out.push({
      eventId: event.eventId,
      at: event.sourceTimestamp ?? event.observedTimestamp,
      level,
      text,
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** Milestone completion is only a percentage when the source lists explicit milestones. */
export function milestoneProgress(task: Task): { completed: number; total: number; percent: number } | null {
  const milestones = task.milestones;
  if (!milestones || milestones.length === 0) return null;
  const completed = milestones.filter((milestone) => milestone.completedAt !== undefined).length;
  return { completed, total: milestones.length, percent: (completed / milestones.length) * 100 };
}
