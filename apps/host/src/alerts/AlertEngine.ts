import type {
  AgentInstance, AgentStatus, Alert, DashboardSettings, EventPayloads, NormalizedEvent, Severity, Timestamp,
} from '@aidash/contracts';

const FAILURE_WINDOW_MS = 5 * 60_000;
const FAILURE_THRESHOLD = 3;

interface AgentWatch {
  workSessionId: string;
  status: AgentStatus;
  lastActivityMs: number;
}

interface FailureWindow {
  count: number;
  firstMs: number;
  lastMs: number;
}

function parseMs(value: Timestamp | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isRunning(status: AgentStatus): boolean {
  return status === 'active' || status === 'awaiting_tool' || status === 'awaiting_other_agent' || status === 'connecting';
}

/** Evidence-based alert rules. Silence alone never proves failure or completion. */
export class AlertEngine {
  private readonly watches = new Map<string, AgentWatch>();
  private readonly raised = new Map<string, Alert>();
  private readonly adapterHealthSources = new Map<string, string>();
  private readonly failures = new Map<string, FailureWindow>();
  private readonly acknowledged = new Set<string>();
  /** Alerts only cover sessions that were live after this engine started. */
  private readonly startedAtMs: number;

  constructor(private readonly stallMs?: number, startedAtMs: number = Date.now()) {
    this.startedAtMs = startedAtMs;
  }

  evaluate(event: NormalizedEvent, settings: DashboardSettings): readonly Alert[] {
    const nowMs = parseMs(event.observedTimestamp) ?? Date.now();
    const alerts: Alert[] = [];
    const agentId = event.agentId;

    if (agentId) {
      const watch: AgentWatch = this.watches.get(agentId)
        ?? { workSessionId: event.workSessionId, status: 'unknown', lastActivityMs: nowMs };
      watch.workSessionId = event.workSessionId;
      watch.lastActivityMs = nowMs;
      if (event.type === 'agent.started' || event.type === 'agent.status' ||
          event.type === 'agent.idle' || event.type === 'agent.stopped') {
        watch.status = (event.payload as EventPayloads['agent.status']).status;
      }
      this.watches.set(agentId, watch);
      if (!isRunning(watch.status)) {
        const resolved = this.resolve(`possibly_stalled:${agentId}`);
        if (resolved) alerts.push(resolved);
      }
    }

    switch (event.type) {
      case 'metric.context': {
        const payload = event.payload as EventPayloads['metric.context'];
        if (agentId && payload.usedTokens !== null && payload.maxTokens !== null && payload.maxTokens > 0) {
          const ratio = payload.usedTokens / payload.maxTokens;
          if (ratio >= settings.thresholds.contextWarnPct / 100) {
            const alert = this.raise(`context_near_limit:${agentId}`, settings, {
              id: `alert:context_near_limit:${agentId}`,
              ruleId: 'context_near_limit',
              title: 'Context near limit',
              summary: `Reported context usage is ${Math.round(ratio * 100)}% of the known capacity.`,
              severity: 'warning',
              workSessionId: event.workSessionId,
              ...(agentId ? { agentId } : {}),
              raisedAt: event.observedTimestamp,
            });
            if (alert) alerts.push(alert);
          }
        }
        break;
      }
      case 'tool.failed': {
        if (!agentId) break;
        const payload = event.payload as EventPayloads['tool.failed'];
        // A denied, interrupted or cancelled call is not a tool failure the agent caused.
        if (payload.outcome !== undefined && payload.outcome !== 'error') break;
        const failureKey = `${event.workSessionId}:${agentId}`;
        const failure = this.failures.get(failureKey) ?? { count: 0, firstMs: nowMs, lastMs: nowMs };
        if (nowMs - failure.firstMs > FAILURE_WINDOW_MS) {
          failure.count = 0;
          failure.firstMs = nowMs;
        }
        failure.count++;
        failure.lastMs = nowMs;
        this.failures.set(failureKey, failure);
        if (failure.count >= FAILURE_THRESHOLD) {
          const alert = this.raise(`repeated_failures:${agentId}`, settings, {
            id: `alert:repeated_failures:${agentId}`,
            ruleId: 'repeated_failures',
            title: 'Repeated tool failures',
            summary: `${failure.count} failures within ${Math.round(FAILURE_WINDOW_MS / 60_000)} minutes.`,
            severity: 'critical',
            workSessionId: event.workSessionId,
            ...(agentId ? { agentId } : {}),
            raisedAt: event.observedTimestamp,
          });
          if (alert) alerts.push(alert);
        }
        break;
      }
      case 'adapter.health': {
        const payload = event.payload as EventPayloads['adapter.health'];
        const key = `adapter_health:${event.source.connectionId}`;
        if (payload.status === 'degraded' || payload.status === 'failed') {
          const severity: Severity = payload.status === 'failed' ? 'critical' : 'warning';
          const alert = this.raise(key, settings, {
            id: `alert:${key}`,
            ruleId: 'adapter_health',
            title: payload.status === 'failed' ? 'Adapter failed' : 'Adapter degraded',
            summary: payload.reason ? payload.reason.slice(0, 200) : `Adapter reported ${payload.status}.`,
            severity,
            workSessionId: event.workSessionId,
            raisedAt: event.observedTimestamp,
          });
          if (alert) {
            this.adapterHealthSources.set(event.source.connectionId, event.source.integrationId);
            alerts.push(alert);
          }
        } else if (payload.status === 'healthy' || payload.status === 'disconnected') {
          alerts.push(...this.resolveAdapterHealth((connectionId) => connectionId === event.source.connectionId));
        }
        break;
      }
      case 'alert.raised': {
        const payload = event.payload as EventPayloads['alert.raised'];
        const key = `source_alert:${payload.alertId}`;
        const alert = this.raise(key, settings, {
          id: `alert:${payload.alertId}`,
          ruleId: payload.ruleId,
          title: payload.title,
          ...(payload.summary ? { summary: payload.summary.slice(0, 200) } : {}),
          severity: event.severity,
          workSessionId: event.workSessionId,
          ...(agentId ? { agentId } : {}),
          raisedAt: event.observedTimestamp,
        });
        if (alert) alerts.push(alert);
        break;
      }
      default:
        break;
    }
    return alerts;
  }

  resolveAdapterHealth(matches: (connectionId: string, integrationId: string) => boolean): readonly Alert[] {
    const alerts: Alert[] = [];
    for (const [connectionId, integrationId] of this.adapterHealthSources) {
      if (!matches(connectionId, integrationId)) continue;
      this.adapterHealthSources.delete(connectionId);
      const alert = this.resolve(`adapter_health:${connectionId}`);
      if (alert) alerts.push(alert);
    }
    return alerts;
  }

  /** Periodic check for known-running agents with no observable activity. */
  sweep(agents: readonly AgentInstance[], settings: DashboardSettings, nowMs = Date.now()): readonly Alert[] {
    const alerts: Alert[] = [];
    const present = new Set<string>();
    const stallMs = this.stallMs ?? settings.thresholds.stallMinutes * 60_000;
    for (const agent of agents) {
      present.add(agent.id);
      const existing = this.watches.get(agent.id);
      const lastActivity = existing?.lastActivityMs ?? parseMs(agent.lastObservedAt) ?? nowMs;
      const watch: AgentWatch = {
        workSessionId: agent.workSessionId,
        status: agent.status,
        lastActivityMs: lastActivity,
      };
      this.watches.set(agent.id, watch);
      const silenceMs = nowMs - lastActivity;
      const key = `possibly_stalled:${agent.id}`;
      // A historic session (last activity before this engine started) is not a live
      // stall, even if the projection has since marked its card stale. Use the base
      // status for running-ness: going stale does not stop a live agent.
      const activityMs = parseMs(agent.liveness?.lastEventAt ?? undefined)
        ?? parseMs(agent.lastObservedAt) ?? lastActivity;
      if (activityMs < this.startedAtMs || !isRunning(agent.status) || silenceMs < stallMs) {
        const resolved = this.resolve(key);
        if (resolved) alerts.push(resolved);
        continue;
      }
      const alert = this.raise(key, settings, {
        id: `alert:possibly_stalled:${agent.id}`,
        ruleId: 'possibly_stalled',
        title: 'Agent possibly stalled',
        summary: `Known running state with no observable activity for ${Math.round(silenceMs / 60_000)} min.`,
        severity: 'warning',
        workSessionId: agent.workSessionId,
        agentId: agent.id,
        raisedAt: new Date(nowMs).toISOString(),
      });
      if (alert) alerts.push(alert);
    }
    for (const agentId of this.watches.keys()) {
      if (present.has(agentId)) continue;
      const resolved = this.resolve(`possibly_stalled:${agentId}`);
      if (resolved) alerts.push(resolved);
    }
    return alerts;
  }

  acknowledge(alertId: string, _now: Timestamp = new Date().toISOString()): void {
    this.acknowledged.add(alertId);
    for (const [key, alert] of this.raised) {
      if (alert.id === alertId) this.raised.set(key, { ...alert, acknowledged: true });
    }
  }

  purge(workSessionId: string): void {
    const purgedAgents = new Set<string>();
    for (const [agentId, watch] of this.watches) {
      if (watch.workSessionId === workSessionId) {
        purgedAgents.add(agentId);
        this.watches.delete(agentId);
      }
    }
    for (const agentId of purgedAgents) this.failures.delete(agentId);
    for (const failureKey of this.failures.keys()) {
      if (failureKey.startsWith(`${workSessionId}:`)) this.failures.delete(failureKey);
    }
    for (const [key, alert] of this.raised) {
      if (alert.workSessionId === workSessionId) {
        this.raised.delete(key);
        this.acknowledged.delete(alert.id);
      }
    }
    for (const connectionId of this.adapterHealthSources.keys()) {
      if (!this.raised.has(`adapter_health:${connectionId}`)) this.adapterHealthSources.delete(connectionId);
    }
  }

  count(): number {
    return this.watches.size + this.raised.size;
  }

  private raise(key: string, settings: DashboardSettings,
    alert: Omit<Alert, 'state' | 'acknowledged' | 'suppressed'>): Alert | null {
    if (settings.suppressedAlertRules.includes(alert.ruleId)) return null;
    const existing = this.raised.get(key);
    const next: Alert = {
      ...alert,
      state: 'active',
      suppressed: false,
      acknowledged: this.acknowledged.has(alert.id) || existing?.acknowledged === true,
    };
    if (existing && existing.state === 'active') {
      const unchanged = existing.severity === next.severity
        && existing.title === next.title
        && existing.summary === next.summary
        && existing.ruleId === next.ruleId
        && existing.agentId === next.agentId
        && existing.workSessionId === next.workSessionId
        && existing.id === next.id;
      if (unchanged) {
        // Same alert re-observed: refresh its timestamp in place, but do not
        // re-notify subscribers with an identical alert.
        if (existing.raisedAt !== next.raisedAt) this.raised.set(key, { ...next, raisedAt: next.raisedAt });
        return null;
      }
    }
    this.raised.set(key, next);
    return next;
  }

  private resolve(key: string): Alert | null {
    const existing = this.raised.get(key);
    if (!existing || existing.state !== 'active') return null;
    const next: Alert = { ...existing, state: 'resolved' };
    this.raised.set(key, next);
    return next;
  }
}
