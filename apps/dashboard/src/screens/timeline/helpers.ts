import { EVENT_FEED_CLASS } from '@aidash/contracts';
import type { AgentInstance, EventType, NormalizedEvent } from '@aidash/contracts';
import { formatDuration, formatNumber } from '../../components/ui/format';
import { formatClock24h } from '../../lib/format';
import { toolWarningOutcome } from '../../lib/toolOutcome';
import { maskAgentName, maskTaskText } from '../../store/privacy';

export type EventCategory = 'task' | 'progress' | 'review' | 'code' | 'alert' | 'tool' | 'git' | 'health';

export const EVENT_CATEGORIES: readonly EventCategory[] = [
  'task', 'progress', 'review', 'code', 'alert', 'tool', 'git', 'health',
];

export const CATEGORY_LABEL: Readonly<Record<EventCategory, string>> = {
  task: 'TASK',
  progress: 'PROGRESS',
  review: 'REVIEW',
  code: 'CODE',
  alert: 'ALERT',
  tool: 'TOOL',
  git: 'GIT',
  health: 'HEALTH',
};

export const CATEGORY_TONE: Readonly<Record<EventCategory, 'iris' | 'cyan' | 'mint' | 'amber' | 'coral' | 'neutral'>> = {
  task: 'iris',
  progress: 'mint',
  review: 'cyan',
  code: 'cyan',
  alert: 'amber',
  tool: 'neutral',
  git: 'neutral',
  health: 'amber',
};

const CATEGORY_BY_TYPE: Readonly<Record<EventType, EventCategory>> = {
  'agent.started': 'progress',
  'agent.status': 'progress',
  'agent.idle': 'progress',
  'agent.stopped': 'progress',
  'task.assigned': 'task',
  'task.started': 'task',
  'task.updated': 'progress',
  'task.blocked': 'task',
  'task.completed': 'task',
  'task.failed': 'task',
  'prompt.created': 'code',
  'response.started': 'code',
  'response.delta': 'code',
  'response.completed': 'code',
  'tool.started': 'tool',
  'tool.completed': 'tool',
  'tool.failed': 'tool',
  'git.changed': 'git',
  'review.requested': 'review',
  'review.passed': 'review',
  'review.rejected': 'review',
  'alert.raised': 'alert',
  'metric.usage': 'health',
  'metric.context': 'health',
  'process.resource': 'health',
  'adapter.health': 'health',
  'ingestion.gap': 'health',
};

export function eventCategory(type: EventType): EventCategory {
  return CATEGORY_BY_TYPE[type];
}

/** Timeline rows render metadata events only; deltas and metric samples stay out of the feed. */
export function isFeedEvent(event: NormalizedEvent): boolean {
  return EVENT_FEED_CLASS[event.type] === 'render';
}

export function eventTime(event: NormalizedEvent): string {
  return formatClock24h(event.sourceTimestamp ?? event.observedTimestamp);
}

export function eventTimeMs(event: NormalizedEvent): number {
  const parsed = Date.parse(event.sourceTimestamp ?? event.observedTimestamp);
  if (Number.isFinite(parsed)) return parsed;
  const observed = Date.parse(event.observedTimestamp);
  return Number.isFinite(observed) ? observed : 0;
}

export type DotTone = 'mint' | 'amber' | 'coral' | 'cyan';

/** Mint completed, amber alert, coral failed, cyan otherwise. */
export function eventDotTone(event: NormalizedEvent): DotTone {
  switch (event.type) {
    case 'tool.failed':
      return toolWarningOutcome(event) ? 'amber' : 'coral';
    case 'task.failed':
    case 'review.rejected':
      return 'coral';
    case 'alert.raised':
      return 'amber';
    case 'task.completed':
    case 'review.passed':
    case 'tool.completed':
    case 'response.completed':
      return 'mint';
    case 'agent.status': {
      if (event.payload.status === 'completed') return 'mint';
      if (event.payload.status === 'failed') return 'coral';
      if (event.payload.status === 'blocked') return 'amber';
      return 'cyan';
    }
    case 'agent.started':
      return 'mint';
    case 'agent.stopped':
      return 'mint';
    default:
      if (event.severity === 'critical') return 'coral';
      if (event.severity === 'warning') return 'amber';
      return 'cyan';
  }
}

export function isAlertRow(event: NormalizedEvent): boolean {
  return eventCategory(event.type) === 'alert';
}

function measuredCount(files: number | null, insertions: number | null, deletions: number | null): string {
  const fileText = formatNumber(files) ?? '—';
  const plusText = formatNumber(insertions) ?? '—';
  const minusText = formatNumber(deletions) ?? '—';
  return `${fileText} files, +${plusText} / −${minusText}`;
}

/** Metadata-only description shown under the title. Never pulls prompts, responses or tool output. */
export function eventDetail(event: NormalizedEvent, privacyMode = false): string | null {
  switch (event.type) {
    case 'agent.started': {
      const parts = [event.payload.role, event.payload.model].filter((part): part is string => Boolean(part));
      return parts.length ? parts.join(' · ') : null;
    }
    case 'agent.status':
      return `${event.payload.status.replace(/_/g, ' ')}${event.payload.activity ? ` · ${event.payload.activity}` : ''}`;
    case 'agent.idle':
      return event.payload.activity ?? 'No activity observed';
    case 'agent.stopped':
      return event.payload.activity ?? null;
    case 'task.assigned':
    case 'task.started':
    case 'task.completed':
    case 'task.failed': {
      const text = event.payload.title;
      return text ? maskTaskText(text, privacyMode) : null;
    }
    case 'task.updated':
    case 'task.blocked': {
      const text = (event.type === 'task.updated' ? event.payload.stage : event.payload.reason) || event.payload.title;
      return text ? maskTaskText(text, privacyMode) : null;
    }
    case 'tool.started':
    case 'tool.completed':
    case 'tool.failed': {
      const parts = [event.payload.tool];
      if (event.payload.durationMs !== undefined) {
        const duration = formatDuration(event.payload.durationMs);
        if (duration) parts.push(duration);
      }
      if (event.payload.summary) parts.push(event.payload.summary);
      return parts.join(' · ');
    }
    case 'git.changed':
      return measuredCount(event.payload.changedFiles, event.payload.insertions, event.payload.deletions);
    case 'review.requested':
      return event.payload.stage ?? event.payload.summary ?? null;
    case 'review.passed':
    case 'review.rejected':
      return event.payload.summary ?? event.payload.stage ?? null;
    case 'alert.raised':
      return `${event.payload.summary ?? 'Alert'} · ${event.severity}`;
    case 'prompt.created':
      return 'Metadata only · content stays in the Chat Inspector';
    case 'response.started':
      return event.payload.model ?? 'Response started';
    case 'response.completed': {
      const duration = formatDuration(event.payload.durationMs ?? null);
      return [event.payload.model, duration].filter((part): part is string => Boolean(part)).join(' · ') || null;
    }
    case 'adapter.health':
      return `${event.payload.status}${event.payload.reason ? ` · ${event.payload.reason}` : ''}`;
    case 'ingestion.gap':
      return 'Source observations missed after the retry buffer filled';
    case 'process.resource': {
      const cpu = event.payload.cpuPercent;
      const ram = event.payload.ramBytes;
      const parts: string[] = [];
      if (cpu !== null) parts.push(`CPU ${cpu.toFixed(1)}%`);
      if (ram !== null) parts.push(`RAM ${formatNumber(ram)} B`);
      return parts.length ? parts.join(' · ') : null;
    }
    case 'metric.usage':
      return 'Usage sample';
    case 'metric.context':
      return 'Context sample';
    default:
      return null;
  }
}

/** Row title; the detail line carries the subject. `agentName` is already privacy-masked. */
export function eventTitle(event: NormalizedEvent, agentName: string): string {
  switch (event.type) {
    case 'agent.started': return `${agentName} started`;
    case 'agent.status': return `${agentName} status changed`;
    case 'agent.idle': return `${agentName} idle`;
    case 'agent.stopped': return `${agentName} stopped`;
    case 'task.assigned': return 'Task assigned';
    case 'task.started': return 'Task started';
    case 'task.updated': return 'Task progress';
    case 'task.blocked': return 'Task blocked';
    case 'task.completed': return 'Task completed';
    case 'task.failed': return 'Task failed';
    case 'tool.started': return 'Tool started';
    case 'tool.completed': return 'Tool completed';
    case 'tool.failed': {
      const outcome = toolWarningOutcome(event);
      return outcome ? `${event.payload.tool} ${outcome}` : 'Tool failed';
    }
    case 'git.changed': return 'Git change';
    case 'review.requested': return 'Review requested';
    case 'review.passed': return 'Review passed';
    case 'review.rejected': return 'Review rejected';
    case 'alert.raised': return event.payload.title;
    case 'prompt.created': return 'Prompt observed';
    case 'response.started': return 'Response started';
    case 'response.delta': return 'Response streaming';
    case 'response.completed': return 'Response completed';
    case 'adapter.health': return `Adapter ${event.payload.status}`;
    case 'ingestion.gap': return 'Ingestion gap';
    case 'process.resource': return 'Resource sample';
    case 'metric.usage': return 'Usage sample';
    case 'metric.context': return 'Context sample';
    default: return 'Event';
  }
}

export interface EventMetaItem {
  label: string;
  value: string;
}

function measuredLabel(value: number | null, formatter: (input: number) => string | null): string {
  return value === null ? '—' : formatter(value) ?? '—';
}

/** Bounded inline metadata for an expanded row. Contains no prompt, response or tool output. */
export function eventMeta(event: NormalizedEvent, privacyMode = false): EventMetaItem[] {
  const items: EventMetaItem[] = [
    { label: 'Event', value: event.type },
    { label: 'Severity', value: toolWarningOutcome(event) ? 'warning' : event.severity },
    { label: 'Quality', value: event.quality },
    { label: 'Host sequence', value: String(event.hostSequence) },
  ];
  switch (event.type) {
    case 'tool.started':
    case 'tool.completed':
    case 'tool.failed':
      items.push({ label: 'Tool', value: event.payload.tool });
      if (event.payload.invocationId) items.push({ label: 'Invocation', value: event.payload.invocationId });
      if (event.payload.durationMs !== undefined) {
        items.push({ label: 'Duration', value: formatDuration(event.payload.durationMs) ?? '—' });
      }
      if (event.payload.summary) items.push({ label: 'Summary', value: event.payload.summary });
      break;
    case 'git.changed': {
      const payload = event.payload;
      items.push({ label: 'Branch', value: payload.branch ?? '—' });
      items.push({ label: 'Dirty', value: payload.dirty === null ? '—' : payload.dirty ? 'yes' : 'no' });
      items.push({ label: 'Changed files', value: measuredLabel(payload.changedFiles, formatNumber) });
      items.push({ label: 'Insertions', value: measuredLabel(payload.insertions, formatNumber) });
      items.push({ label: 'Deletions', value: measuredLabel(payload.deletions, formatNumber) });
      break;
    }
    case 'task.assigned':
    case 'task.started':
    case 'task.updated':
    case 'task.blocked':
    case 'task.completed':
    case 'task.failed': {
      const payload = event.payload;
      if (payload.title) items.push({ label: 'Task', value: maskTaskText(payload.title, privacyMode) });
      if (payload.stage) items.push({ label: 'Stage', value: maskTaskText(payload.stage, privacyMode) });
      if (payload.reason) items.push({ label: 'Reason', value: maskTaskText(payload.reason, privacyMode) });
      if (payload.ownerAgentId) items.push({ label: 'Owner', value: payload.ownerAgentId });
      break;
    }
    case 'review.requested':
    case 'review.passed':
    case 'review.rejected': {
      const payload = event.payload;
      if (payload.stage) items.push({ label: 'Stage', value: payload.stage });
      if (payload.summary) items.push({ label: 'Summary', value: payload.summary });
      if (payload.reviewerAgentId) items.push({ label: 'Reviewer', value: payload.reviewerAgentId });
      break;
    }
    case 'alert.raised':
      items.push({ label: 'Rule', value: event.payload.ruleId });
      items.push({ label: 'Alert', value: event.payload.alertId });
      if (event.payload.summary) items.push({ label: 'Summary', value: event.payload.summary });
      break;
    case 'agent.started':
    case 'agent.status':
    case 'agent.idle':
    case 'agent.stopped':
      items.push({ label: 'Status', value: event.payload.status.replace(/_/g, ' ') });
      if (event.payload.role) items.push({ label: 'Role', value: event.payload.role });
      if (event.payload.model) items.push({ label: 'Model', value: event.payload.model });
      if (event.payload.provider) items.push({ label: 'Provider', value: event.payload.provider });
      break;
    case 'adapter.health':
      items.push({ label: 'Status', value: event.payload.status });
      if (event.payload.reason) items.push({ label: 'Reason', value: event.payload.reason });
      break;
    default:
      break;
  }
  if (event.sourceTimestamp) items.push({ label: 'Source time', value: event.sourceTimestamp });
  return items;
}

export interface AgentLookupEntry {
  agent: AgentInstance;
  index: number;
}

export function agentLookup(agents: readonly AgentInstance[]): Map<string, AgentLookupEntry> {
  const lookup = new Map<string, AgentLookupEntry>();
  agents.forEach((agent, index) => lookup.set(agent.id, { agent, index }));
  return lookup;
}

export function displayAgentName(entry: AgentLookupEntry | undefined, privacyMode: boolean): string {
  if (!entry) return 'System';
  return maskAgentName(entry.agent.name, entry.index, privacyMode);
}

export function readQueryParam(name: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return new URLSearchParams(window.location.search).get(name);
  } catch {
    return null;
  }
}

/** Navigate with a query string without touching the shared router contract. */
export function navigateWithQuery(path: string): void {
  if (typeof window === 'undefined') return;
  window.history.pushState(null, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}
