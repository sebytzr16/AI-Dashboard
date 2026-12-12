import type { AgentInstance, AgentStatus, Alert, DashboardSnapshot, Severity } from '@aidash/contracts';
import { formatRelativeAge } from '../../components/ui/format';
import { readStoredFlag, writeStoredFlag } from '../../lib/kiosk';
import { maskTaskText } from '../../store/privacy';

/**
 * Glance mode: the across-the-room view of the wall tablet. Everything here is a
 * display derivation of the read-only snapshot; no value is invented and unknown
 * states are reported separately, never folded into a known count.
 */

export type GlanceBucket = 'running' | 'waiting' | 'failed' | 'done';
export type GlanceBucketOrUnknown = GlanceBucket | 'unknown';

export const GLANCE_BUCKETS = ['running', 'waiting', 'failed', 'done'] as const;

const BUCKET_BY_STATUS: Readonly<Record<AgentStatus, GlanceBucketOrUnknown>> = {
  connecting: 'running',
  active: 'running',
  awaiting_tool: 'waiting',
  awaiting_other_agent: 'waiting',
  idle: 'waiting',
  blocked: 'waiting',
  completed: 'done',
  cancelled: 'done',
  failed: 'failed',
  disconnected: 'failed',
  unknown: 'unknown',
  stale: 'unknown',
};

export function agentGlanceBucket(status: AgentStatus): GlanceBucketOrUnknown {
  return BUCKET_BY_STATUS[status] ?? 'unknown';
}

export interface GlanceCounts {
  running: number;
  waiting: number;
  failed: number;
  done: number;
  unknown: number;
}

/** Counts by effective status: a host-computed state beats the last reported one. */
export function glanceCounts(agents: readonly AgentInstance[]): GlanceCounts {
  const counts: GlanceCounts = { running: 0, waiting: 0, failed: 0, done: 0, unknown: 0 };
  for (const agent of agents) {
    counts[agentGlanceBucket(agent.effectiveStatus ?? agent.status)] += 1;
  }
  return counts;
}

export type UrgentTone = 'coral' | 'amber' | 'iris';

export interface GlanceUrgent {
  kind: 'alert' | 'agent';
  tone: UrgentTone;
  title: string;
  detail: string | null;
  asOf: string | null;
}

export interface MostUrgentOptions {
  privacyMode?: boolean;
}

const SEVERITY_RANK: Readonly<Record<Severity, number>> = { critical: 0, warning: 1, info: 2 };
const ALERT_TONE: Readonly<Record<Severity, UrgentTone>> = { critical: 'coral', warning: 'amber', info: 'iris' };
const URGENT_AGENT_STATUSES: ReadonlySet<AgentStatus> = new Set(['failed', 'disconnected', 'blocked']);

const AGENT_STATUS_LABEL: Partial<Record<AgentStatus, string>> = {
  failed: 'Failed',
  disconnected: 'Disconnected',
  blocked: 'Blocked',
};

function raisedAtMs(alert: Alert): number {
  const parsed = Date.parse(alert.raisedAt);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

function observedAtMs(agent: AgentInstance): number {
  const parsed = agent.lastObservedAt ? Date.parse(agent.lastObservedAt) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function agentName(agent: AgentInstance, index: number, privacyMode: boolean): string {
  return privacyMode ? `Agent ${index + 1}` : agent.name;
}

function alertItem(alert: Alert, privacyMode: boolean): GlanceUrgent {
  return {
    kind: 'alert',
    tone: ALERT_TONE[alert.severity],
    title: maskTaskText(alert.title, privacyMode),
    detail: privacyMode ? null : alert.summary ?? null,
    asOf: alert.raisedAt,
  };
}

/**
 * The one thing worth reading from across the room: the worst critical/warning
 * alert, else the most recently observed failed/blocked agent, else the worst
 * informational alert. An info alert alone never preempts a failed agent.
 * Resolved and suppressed alerts never win, and a healthy session reports no
 * urgent item. Alert text is masked in privacy mode.
 */
export function mostUrgentItem(
  snapshot: Pick<DashboardSnapshot, 'agents' | 'alerts'>,
  options: MostUrgentOptions = {},
): GlanceUrgent | null {
  const privacyMode = options.privacyMode === true;
  const activeAlerts = snapshot.alerts
    .filter((alert) => alert.state === 'active' && !alert.suppressed)
    .sort((left, right) => {
      if (SEVERITY_RANK[left.severity] !== SEVERITY_RANK[right.severity]) {
        return SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity];
      }
      return raisedAtMs(left) - raisedAtMs(right);
    });
  const alert = activeAlerts[0];

  const urgentAgents = snapshot.agents
    .map((agent, index) => ({ agent, index }))
    .filter(({ agent }) => URGENT_AGENT_STATUSES.has(agent.effectiveStatus ?? agent.status))
    .sort((left, right) => {
      const leftStatus = left.agent.effectiveStatus ?? left.agent.status;
      const rightStatus = right.agent.effectiveStatus ?? right.agent.status;
      const leftFailed = leftStatus !== 'blocked';
      const rightFailed = rightStatus !== 'blocked';
      if (leftFailed !== rightFailed) return leftFailed ? -1 : 1;
      return observedAtMs(right.agent) - observedAtMs(left.agent);
    });
  const urgentAgent = urgentAgents[0];

  if (!urgentAgent) return alert ? alertItem(alert, privacyMode) : null;
  if (alert && alert.severity !== 'info') return alertItem(alert, privacyMode);

  const status = urgentAgent.agent.effectiveStatus ?? urgentAgent.agent.status;
  return {
    kind: 'agent',
    tone: status === 'blocked' ? 'amber' : 'coral',
    title: agentName(urgentAgent.agent, urgentAgent.index, privacyMode),
    detail: AGENT_STATUS_LABEL[status] ?? null,
    asOf: urgentAgent.agent.lastObservedAt,
  };
}

/** Relative age of the newest host snapshot; null when the timestamp is unknown. */
export function lastUpdateAge(asOf: string | null | undefined, now: number = Date.now()): string | null {
  return formatRelativeAge(asOf, now);
}

// ---------- device-local idle setting ----------

export const GLANCE_PATH = '/glance';
export const PAIR_PATH = '/pair';
export const IDLE_GLANCE_ENABLED_KEY = 'aidash.idleGlance.enabled';
export const IDLE_GLANCE_MINUTES_KEY = 'aidash.idleGlance.minutes';
export const DEFAULT_IDLE_GLANCE_MINUTES = 10;
export const MIN_IDLE_GLANCE_MINUTES = 1;
export const MAX_IDLE_GLANCE_MINUTES = 120;

export interface IdleGlanceSettings {
  enabled: boolean;
  minutes: number;
}

const minutesOverrides = new Map<string, number>();

export function clampIdleMinutes(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_IDLE_GLANCE_MINUTES;
  return Math.min(MAX_IDLE_GLANCE_MINUTES, Math.max(MIN_IDLE_GLANCE_MINUTES, Math.round(value)));
}

function readStoredMinutes(): number {
  const override = minutesOverrides.get(IDLE_GLANCE_MINUTES_KEY);
  if (override !== undefined) return override;
  try {
    const raw = typeof window === 'undefined' ? null : window.localStorage.getItem(IDLE_GLANCE_MINUTES_KEY);
    if (raw === null) return DEFAULT_IDLE_GLANCE_MINUTES;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampIdleMinutes(parsed) : DEFAULT_IDLE_GLANCE_MINUTES;
  } catch {
    return DEFAULT_IDLE_GLANCE_MINUTES;
  }
}

function writeStoredMinutes(value: number): void {
  try {
    const storage = typeof window === 'undefined' ? null : window.localStorage;
    if (!storage) {
      minutesOverrides.set(IDLE_GLANCE_MINUTES_KEY, value);
      return;
    }
    storage.setItem(IDLE_GLANCE_MINUTES_KEY, String(value));
    minutesOverrides.delete(IDLE_GLANCE_MINUTES_KEY);
  } catch {
    minutesOverrides.set(IDLE_GLANCE_MINUTES_KEY, value);
  }
}

export function readIdleGlanceSettings(): IdleGlanceSettings {
  return {
    enabled: readStoredFlag(IDLE_GLANCE_ENABLED_KEY, false),
    minutes: readStoredMinutes(),
  };
}

const idleGlanceListeners = new Set<() => void>();

export function subscribeIdleGlanceSettings(listener: () => void): () => void {
  idleGlanceListeners.add(listener);
  return () => {
    idleGlanceListeners.delete(listener);
  };
}

export function writeIdleGlanceSettings(next: IdleGlanceSettings): void {
  writeStoredFlag(IDLE_GLANCE_ENABLED_KEY, next.enabled);
  writeStoredMinutes(clampIdleMinutes(next.minutes));
  for (const listener of idleGlanceListeners) listener();
}

export function idleGlanceThresholdMs(minutes: number): number {
  return clampIdleMinutes(minutes) * 60_000;
}

/**
 * True only on a dashboard route after the configured idle time. The glance screen
 * itself and pairing are excluded, so the idle timer never fights the owner or the
 * pairing gate.
 */
export function shouldShowGlance(path: string, idleMs: number, settings: IdleGlanceSettings): boolean {
  if (!settings.enabled) return false;
  if (path === GLANCE_PATH || path === PAIR_PATH) return false;
  return idleMs >= idleGlanceThresholdMs(settings.minutes);
}
