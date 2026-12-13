import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { AgentStatus, DashboardSnapshot, Severity, Timestamp } from '@aidash/contracts';
import { maskAgentName, maskTaskText } from '../store/privacy';

/**
 * Alerts are derived read-only from the snapshot. Acknowledgement is a device-local
 * display state: it never changes the host snapshot and is never sent to an agent.
 */
export const ACKNOWLEDGED_ALERTS_KEY = 'aidash.alerts.acknowledged';
const ACKNOWLEDGED_SESSION_KEY = 'aidash.alerts.acknowledged.session';
const MAX_ACKNOWLEDGED = 200;

export interface AlertItem {
  id: string;
  title: string;
  summary?: string;
  severity: Severity;
  raisedAt: Timestamp;
  projectId?: string;
  agentId?: string;
  agentName?: string;
}

export interface CollectAlertsOptions {
  hasGap?: boolean;
  /** Increments each time a new gap window starts, so a recurrence is a new alert. */
  gapOccurrence?: string | number;
  privacyMode?: boolean;
}

/** Last known ids when localStorage cannot be read or written (blocked storage). */
const acknowledgedOverrides = new Set<string>();
/** Session the current acknowledgements belong to, kept in memory for blocked storage. */
let acknowledgedSessionId: string | null = null;

function localStore(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readAcknowledgedAlertIds(): string[] {
  const ids = new Set<string>();
  try {
    const raw = localStore()?.getItem(ACKNOWLEDGED_ALERTS_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          if (typeof id === 'string') ids.add(id);
        }
      }
    }
  } catch {
    // Blocked or malformed storage falls back to the in-memory set below.
  }
  for (const id of acknowledgedOverrides) ids.add(id);
  return [...ids];
}

/**
 * Module-level store: every mounted acknowledgement consumer subscribes here, so the bell
 * badge and the drawer (or any other hook instance) never disagree about what was acked.
 */
const acknowledgedListeners = new Set<() => void>();

/**
 * Snapshot handed to `useSyncExternalStore`. It is dropped on every change so repeated
 * reads within one render return the same array reference, while a change produces a
 * fresh array the hook can compare against the previous one.
 */
let acknowledgedSnapshot: readonly string[] | null = null;

/** Empty list used for the server snapshot, where device storage cannot be read. */
const NO_ACKNOWLEDGED_IDS: readonly string[] = [];

export function subscribeAcknowledgedAlerts(listener: () => void): () => void {
  acknowledgedListeners.add(listener);
  return () => {
    acknowledgedListeners.delete(listener);
  };
}

export function getAcknowledgedAlertsSnapshot(): readonly string[] {
  if (acknowledgedSnapshot === null) acknowledgedSnapshot = readAcknowledgedAlertIds();
  return acknowledgedSnapshot;
}

export function getAcknowledgedAlertsServerSnapshot(): readonly string[] {
  return NO_ACKNOWLEDGED_IDS;
}

/** Invalidate the snapshot and tell every subscriber to re-read the acknowledgement list. */
function notifyAcknowledgedChange(): void {
  acknowledgedSnapshot = null;
  for (const listener of [...acknowledgedListeners]) {
    try {
      listener();
    } catch {
      // A failing subscriber must not stop the others from re-reading.
    }
  }
}

export function acknowledgeAlertId(alertId: string): void {
  if (!alertId) return;
  const ids = readAcknowledgedAlertIds().filter((id) => id !== alertId);
  ids.push(alertId);
  const bounded = ids.slice(-MAX_ACKNOWLEDGED);
  try {
    const store = localStore();
    if (!store) throw new Error('Storage unavailable');
    store.setItem(ACKNOWLEDGED_ALERTS_KEY, JSON.stringify(bounded));
    for (const id of bounded) acknowledgedOverrides.delete(id);
  } catch {
    acknowledgedOverrides.clear();
    for (const id of bounded) acknowledgedOverrides.add(id);
  }
  notifyAcknowledgedChange();
}

export function clearAcknowledgedAlerts(): void {
  try {
    localStore()?.removeItem(ACKNOWLEDGED_ALERTS_KEY);
  } catch {
    // Blocked storage still clears the in-memory fallback.
  }
  acknowledgedOverrides.clear();
  notifyAcknowledgedChange();
}

/**
 * Drops acknowledgements recorded under a different WorkSession. A session id that is
 * not known yet (before the first snapshot) keeps the existing ids so a reload of the
 * same session does not clear them.
 */
export function syncAcknowledgedSession(workSessionId: string | null | undefined): void {
  if (!workSessionId) return;
  const store = localStore();
  if (acknowledgedSessionId === null) {
    try {
      acknowledgedSessionId = store?.getItem(ACKNOWLEDGED_SESSION_KEY) ?? null;
    } catch {
      acknowledgedSessionId = null;
    }
  }
  if (acknowledgedSessionId === workSessionId) return;
  // Clearing on a session change notifies subscribers, so open drawers/badges drop the ids.
  if (acknowledgedSessionId !== null) clearAcknowledgedAlerts();
  acknowledgedSessionId = workSessionId;
  try {
    store?.setItem(ACKNOWLEDGED_SESSION_KEY, workSessionId);
  } catch {
    // Blocked storage still tracks the session in memory for this page.
  }
}

/** Test-only reset for the in-memory fallback; does not touch localStorage. */
export function resetAcknowledgedAlertsForTests(): void {
  acknowledgedOverrides.clear();
  acknowledgedSessionId = null;
  notifyAcknowledgedChange();
}

export function unacknowledgedAlertCount(items: readonly AlertItem[], acknowledged: ReadonlySet<string>): number {
  let count = 0;
  for (const item of items) {
    if (!acknowledged.has(item.id)) count += 1;
  }
  return count;
}

/** Newest first; unparseable timestamps sort last without being hidden. */
export function sortAlertItems(items: readonly AlertItem[]): AlertItem[] {
  const time = (value: Timestamp): number => {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return [...items].sort((a, b) => {
    const delta = time(b.raisedAt) - time(a.raisedAt);
    return delta !== 0 ? delta : a.id.localeCompare(b.id);
  });
}

type DerivedAgentKind = 'failed' | 'blocked';

/** Host rule that already covers each derived agent condition, when one exists. */
const HOST_AGENT_RULE: Record<DerivedAgentKind, string> = {
  failed: 'agent_failed',
  blocked: 'agent_blocked',
};

/**
 * A stale agent is a historic session loaded from a previous day, not a live
 * problem: the agent card already says so, so it never produces an alert row.
 */
function derivedAgentKind(status: AgentStatus): DerivedAgentKind | null {
  if (status === 'failed') return 'failed';
  if (status === 'blocked') return 'blocked';
  return null;
}

/**
 * Occurrence discriminator appended to a derived id. It is the timestamp or counter of the
 * evidence that first raised the condition, so the id stays stable while the condition
 * persists but a recurrence becomes a new alert (and re-increments the badge).
 */
function occurrence(parts: readonly (string | number | null | undefined)[]): string {
  const present = parts
    .filter((part): part is string | number => part !== null && part !== undefined && part !== '')
    .map(String);
  return present.length ? `:${present.join(':')}` : '';
}

/**
 * Current alerts for the drawer: host-raised alerts plus the snapshot conditions the
 * owner must see (failed/blocked agents, blocked/failed tasks, capacity drops, gaps).
 * Resolved and suppressed alerts are excluded, and a stale agent never raises a row.
 */
export function collectAlerts(
  snapshot: DashboardSnapshot | null,
  options: CollectAlertsOptions = {},
): AlertItem[] {
  if (!snapshot) return [];
  const { hasGap = false, gapOccurrence, privacyMode = false } = options;
  const sessionScope = snapshot.workSession?.id ?? 'unknown';
  const agentIndex = new Map(snapshot.agents.map((agent, index) => [agent.id, { agent, index }]));
  const agentFields = (agentId: string | undefined): Pick<AlertItem, 'agentId' | 'agentName'> => {
    if (!agentId) return {};
    const entry = agentIndex.get(agentId);
    if (!entry) return { agentId };
    return { agentId, agentName: maskAgentName(entry.agent.name, entry.index, privacyMode) };
  };

  const items: AlertItem[] = [];
  const seen = new Set<string>();
  const push = (item: AlertItem): void => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    items.push(item);
  };

  // Host conditions already covered by an active alert: the matching derived row is
  // skipped so one condition never shows twice or inflates the badge.
  const coveredAgentConditions = new Set<string>();
  const coveredTaskConditions = new Set<string>();

  for (const alert of snapshot.alerts) {
    if (alert.state !== 'active' || alert.suppressed) continue;
    if (alert.agentId) coveredAgentConditions.add(`${alert.ruleId}:${alert.agentId}`);
    if (alert.taskId) coveredTaskConditions.add(`${alert.ruleId}:${alert.taskId}`);
    push({
      id: alert.id,
      title: maskTaskText(alert.title, privacyMode),
      ...(alert.summary ? { summary: maskTaskText(alert.summary, privacyMode) } : {}),
      severity: alert.severity,
      raisedAt: alert.raisedAt,
      ...(alert.projectId ? { projectId: alert.projectId } : {}),
      ...agentFields(alert.agentId),
    });
  }

  for (const entry of snapshot.agents) {
    // Derive from the base status: a failed or blocked agent that later reads as
    // `stale` must keep its row. A stale status itself derives no row.
    const kind = derivedAgentKind(entry.status);
    if (!kind) continue;
    if (coveredAgentConditions.has(`${HOST_AGENT_RULE[kind]}:${entry.id}`)) continue;
    const index = agentIndex.get(entry.id)?.index ?? 0;
    const name = maskAgentName(entry.name, index, privacyMode);
    const raisedAt = entry.statusProvenance?.asOf ?? entry.lastObservedAt ?? snapshot.asOf;
    push({
      id: `derived:agent_${kind}:${sessionScope}:${entry.id}${occurrence([entry.statusProvenance?.asOf])}`,
      title: kind === 'failed' ? 'Agent failed' : 'Agent blocked',
      summary: `${name} reported a ${kind} state.`,
      severity: kind === 'failed' ? 'critical' : 'warning',
      raisedAt,
      ...(entry.projectId ? { projectId: entry.projectId } : {}),
      agentId: entry.id,
      agentName: name,
    });
  }

  for (const task of snapshot.tasks) {
    if (task.status !== 'blocked' && task.status !== 'failed') continue;
    const blocked = task.status === 'blocked';
    if (coveredTaskConditions.has(`${blocked ? 'task_blocked' : 'task_failed'}:${task.id}`)) continue;
    const title = maskTaskText(task.title, privacyMode);
    const raisedAt = task.completedAt ?? task.startedAt ?? snapshot.asOf;
    push({
      id: `derived:task_${task.status}:${sessionScope}:${task.id}${occurrence([task.completedAt ?? task.startedAt])}`,
      title: blocked ? 'Task blocked' : 'Task failed',
      summary: blocked
        ? (task.blockingReason ? maskTaskText(task.blockingReason, privacyMode) : `${title} is waiting.`)
        : title,
      severity: blocked ? 'warning' : 'critical',
      raisedAt,
      ...(task.projectId ? { projectId: task.projectId } : {}),
      ...agentFields(task.ownerAgentId),
    });
  }

  const agentsDropped = snapshot.capacity?.agentsDropped ?? 0;
  const tasksDropped = snapshot.capacity?.tasksDropped ?? 0;
  if (agentsDropped > 0 || tasksDropped > 0) {
    push({
      id: `derived:capacity:${sessionScope}${occurrence([agentsDropped, tasksDropped])}`,
      title: 'Host capacity reached',
      summary: `Dropped ${agentsDropped} agent observations and ${tasksDropped} task observations.`,
      severity: 'warning',
      raisedAt: snapshot.asOf,
    });
  }

  if (hasGap) {
    push({
      id: `derived:gap:${sessionScope}${occurrence([gapOccurrence])}`,
      title: 'Some events are unavailable',
      summary: 'The host reported a gap in the event stream. Some current values may be incomplete.',
      severity: 'warning',
      raisedAt: snapshot.asOf,
    });
  }

  return sortAlertItems(items);
}

export interface AlertSelectorState {
  snapshot: DashboardSnapshot | null;
  hasGap?: boolean;
  gapGeneration?: string | number;
  privacyMode?: boolean;
}

let cachedAlertState: AlertSelectorState | null = null;
let cachedAlertItems: AlertItem[] = [];

/**
 * One selector feeds the header bell, the alerts drawer and the Overview/Workflow
 * ALERTS tiles, so they always count the same current alerts. The result is cached by
 * slice identity so zustand does not see a fresh array on every state change.
 */
export function selectAlertItems(state: AlertSelectorState): AlertItem[] {
  const snapshot = state.snapshot ?? null;
  const hasGap = state.hasGap ?? false;
  const gapOccurrence = state.gapGeneration;
  const privacyMode = state.privacyMode ?? false;
  const previous = cachedAlertState;
  if (
    previous !== null &&
    previous.snapshot === snapshot &&
    (previous.hasGap ?? false) === hasGap &&
    previous.gapGeneration === gapOccurrence &&
    (previous.privacyMode ?? false) === privacyMode
  ) {
    return cachedAlertItems;
  }
  cachedAlertItems = collectAlerts(snapshot, {
    hasGap,
    ...(gapOccurrence === undefined ? {} : { gapOccurrence }),
    privacyMode,
  });
  cachedAlertState = {
    snapshot,
    hasGap,
    ...(gapOccurrence === undefined ? {} : { gapGeneration: gapOccurrence }),
    privacyMode,
  };
  return cachedAlertItems;
}

export interface AcknowledgedAlerts {
  acknowledged: ReadonlySet<string>;
  acknowledge: (alertId: string) => void;
  clear: () => void;
}

/**
 * Device-local acknowledgement state shared by the bell badge and the drawer.
 *
 * The ids live in one module-level store, so every instance of this hook renders from the
 * same list: acknowledging in the drawer updates the badge immediately and vice versa.
 */
export function useAcknowledgedAlerts(workSessionId: string | null = null): AcknowledgedAlerts {
  const ids = useSyncExternalStore(
    subscribeAcknowledgedAlerts,
    getAcknowledgedAlertsSnapshot,
    getAcknowledgedAlertsServerSnapshot,
  );
  useEffect(() => {
    // A session change clears the stored ids, which notifies the store and re-renders.
    syncAcknowledgedSession(workSessionId);
  }, [workSessionId]);
  const acknowledged = useMemo(() => new Set(ids), [ids]);
  const acknowledge = useCallback((alertId: string) => {
    acknowledgeAlertId(alertId);
  }, []);
  const clear = useCallback(() => {
    clearAcknowledgedAlerts();
  }, []);
  return { acknowledged, acknowledge, clear };
}
