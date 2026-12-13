import { EVENT_FEED_CLASS } from '@aidash/contracts';
import type { AgentInstance, EventType, NormalizedEvent } from '@aidash/contracts';
import { maskAgentName, maskTaskText, maskWorktreeLabel } from '../../store/privacy';

export type TimelineCategory =
  | 'agent' | 'task' | 'tool' | 'git' | 'review' | 'alert' | 'message' | 'failed' | 'health';

export const CATEGORY_LABEL: Readonly<Record<TimelineCategory, string>> = {
  agent: 'Agent',
  task: 'Task',
  tool: 'Tool',
  git: 'Git',
  review: 'Review',
  alert: 'Alert',
  message: 'Message',
  failed: 'Failed',
  health: 'Health',
};

/** Colours from the design system: Tool cyan, Message iris, Agent mint, Alert amber, Failed coral. */
export const CATEGORY_TONE: Readonly<Record<TimelineCategory, 'iris' | 'cyan' | 'mint' | 'amber' | 'coral' | 'neutral'>> = {
  agent: 'mint',
  task: 'cyan',
  tool: 'cyan',
  git: 'neutral',
  review: 'amber',
  alert: 'amber',
  message: 'iris',
  failed: 'coral',
  health: 'neutral',
};

const CATEGORY_BY_TYPE: Readonly<Record<EventType, TimelineCategory>> = {
  'agent.started': 'agent',
  'agent.status': 'agent',
  'agent.idle': 'agent',
  'agent.stopped': 'agent',
  'task.assigned': 'task',
  'task.started': 'task',
  'task.updated': 'task',
  'task.blocked': 'task',
  'task.completed': 'task',
  'task.failed': 'failed',
  'prompt.created': 'message',
  'response.started': 'message',
  'response.delta': 'message',
  'response.completed': 'message',
  'tool.started': 'tool',
  'tool.completed': 'tool',
  'tool.failed': 'failed',
  'git.changed': 'git',
  'review.requested': 'review',
  'review.passed': 'review',
  'review.rejected': 'failed',
  'alert.raised': 'alert',
  'metric.usage': 'agent',
  'metric.context': 'agent',
  'process.resource': 'health',
  'adapter.health': 'health',
  'ingestion.gap': 'health',
};

export function eventCategory(type: EventType): TimelineCategory {
  return CATEGORY_BY_TYPE[type];
}

/** Fallback subagent row pitch, used only until a rendered row has been measured. */
export const GROUP_ROW_PITCH = 28;
/** Before the first measurement the panel keeps the historical glance size. */
export const GROUP_FALLBACK_ROWS = 4;
/** Height reserved for the "+N more" line (text plus the table gap above it). */
export const GROUP_MORE_LINE_HEIGHT = 24;

/**
 * Visible subagent rows for the space the table actually has: the panel measures its
 * own height and subtracts the panel header and the rendered footer before calling this.
 * `rowPitch` is measured from a real row (height + gap); the old 70 px constant made
 * the table show three rows even when the cell had room for all eight.
 */
export function groupRowsForTable(
  tableHeight: number | null | undefined,
  memberCount: number,
  rowPitch: number = GROUP_ROW_PITCH,
): number {
  if (memberCount <= 0) return 0;
  if (tableHeight === null || tableHeight === undefined
    || !Number.isFinite(tableHeight) || tableHeight <= 0) {
    return Math.min(memberCount, GROUP_FALLBACK_ROWS);
  }
  const pitch = Number.isFinite(rowPitch) && rowPitch > 0 ? rowPitch : GROUP_ROW_PITCH;
  const fitting = Math.floor(tableHeight / pitch);
  if (fitting >= memberCount) return memberCount;
  // Some members stay behind "+N more"; that line also needs room in the table.
  return Math.max(
    1,
    Math.min(memberCount, Math.floor(Math.max(0, tableHeight - GROUP_MORE_LINE_HEIGHT) / pitch)),
  );
}

export function isFeedEvent(event: NormalizedEvent): boolean {
  return EVENT_FEED_CLASS[event.type] === 'render';
}

function pad2(value: number): string {
  return value.toString().padStart(2, '0');
}

/** 24-hour HH:MM:SS in local time; tabular numerals are applied by the strip CSS. */
export function eventTime(event: NormalizedEvent): string {
  const timestamp = event.sourceTimestamp ?? event.observedTimestamp;
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return timestamp;
  const date = new Date(parsed);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export interface TimelineRow {
  event: NormalizedEvent;
  category: TimelineCategory;
  time: string;
  text: string;
}

/**
 * Events visible under one project filter. An event's own project scope wins;
 * otherwise its agent's project decides. An event that cannot be attributed to a
 * project stays visible, so the filter never hides host-wide health events.
 */
export function eventsInProject(
  events: readonly NormalizedEvent[],
  agents: readonly AgentInstance[],
  projectId: string | null,
): readonly NormalizedEvent[] {
  if (!projectId) return events;
  const projectByAgent = new Map(agents.map((agent) => [agent.id, agent.projectId]));
  return events.filter((event) => {
    if (event.projectId) return event.projectId === projectId;
    const agentProject = event.agentId ? projectByAgent.get(event.agentId) : undefined;
    return agentProject === undefined || agentProject === projectId;
  });
}

/** Newest-first feed rows, bounded to the strip height. */
export function timelineRows(
  events: readonly NormalizedEvent[],
  agents: readonly AgentInstance[],
  filter: TimelineCategory | 'all',
  privacyMode: boolean,
  maxRows: number,
): TimelineRow[] {
  if (maxRows <= 0) return [];
  const index = new Map<string, { agent: AgentInstance; index: number }>();
  agents.forEach((agent, position) => index.set(agent.id, { agent, index: position }));
  return events
    .filter(isFeedEvent)
    .filter((event) => filter === 'all' || eventCategory(event.type) === filter)
    .slice(-maxRows)
    .reverse()
    .map((event) => ({
      event,
      category: eventCategory(event.type),
      time: eventTime(event),
      text: eventSummary(event, index, privacyMode),
    }));
}

/** Metadata-only summaries; prompts, responses and tool output never enter this list. */
function taskSummary(action: string, text: string | undefined, privacyMode: boolean): string {
  return text ? `${action}: ${maskTaskText(text, privacyMode)}` : action;
}

export function eventSummary(
  event: NormalizedEvent,
  agents: ReadonlyMap<string, { agent: AgentInstance; index: number }>,
  privacyMode: boolean,
  worktreeIndex?: ReadonlyMap<string, number>,
): string {
  const agent = event.agentId ? agents.get(event.agentId) : undefined;
  const agentName = agent ? maskAgentName(agent.agent.name, agent.index, privacyMode) : 'Agent';
  switch (event.type) {
    case 'agent.started': return `${agentName} started${event.payload.role ? ` as ${event.payload.role}` : ''}`;
    case 'agent.status': return `${agentName} is ${event.payload.status.replace(/_/g, ' ')}${event.payload.activity ? `: ${maskTaskText(event.payload.activity, privacyMode)}` : ''}`;
    case 'agent.idle': return `${agentName} is idle`;
    case 'agent.stopped': return `${agentName} stopped`;
    case 'task.assigned': return taskSummary('Task assigned', event.payload.title, privacyMode);
    case 'task.started': return taskSummary('Task started', event.payload.title, privacyMode);
    case 'task.updated': return taskSummary('Task updated', event.payload.stage, privacyMode);
    case 'task.blocked': return taskSummary('Task blocked', event.payload.reason, privacyMode);
    case 'task.completed': return taskSummary('Task completed', event.payload.title, privacyMode);
    case 'task.failed': return taskSummary('Task failed', event.payload.title, privacyMode);
    case 'tool.started': return `${agentName} started ${event.payload.tool}`;
    case 'tool.completed': return `${agentName} finished ${event.payload.tool}`;
    case 'tool.failed': return `${agentName}: ${event.payload.tool} failed`;
    case 'git.changed': {
      // Branch names can carry a project name, so privacy mode masks them like the
      // workflow feed does rather than rendering the raw value.
      const position = event.worktreeId && worktreeIndex ? worktreeIndex.get(event.worktreeId) ?? 0 : 0;
      const branch = event.payload.branch
        ? maskWorktreeLabel(event.payload.branch, position, privacyMode) : null;
      return `Git change${branch ? ` on ${branch}` : ''}`;
    }
    case 'review.requested': return `Review requested${event.payload.stage ? `: ${maskTaskText(event.payload.stage, privacyMode)}` : ''}`;
    case 'review.passed': return `Review passed${event.payload.summary ? `: ${maskTaskText(event.payload.summary, privacyMode)}` : ''}`;
    case 'review.rejected': return `Review rejected${event.payload.summary ? `: ${maskTaskText(event.payload.summary, privacyMode)}` : ''}`;
    case 'alert.raised': return maskTaskText(event.payload.title, privacyMode);
    case 'prompt.created': return `${agentName}: prompt metadata only`;
    case 'response.started': return `${agentName}: response started`;
    case 'response.delta': return `${agentName}: response streaming`;
    case 'response.completed': return `${agentName}: response completed`;
    case 'metric.usage': return `${agentName}: usage sample`;
    case 'metric.context': return `${agentName}: context sample`;
    case 'process.resource': return 'Resource sample';
    case 'adapter.health': return `Adapter ${event.payload.status}`;
    case 'ingestion.gap': return 'Ingestion gap';
    default: return 'Event';
  }
}
