import { ArrowUpRight, Activity } from 'lucide-react';
import { memo } from 'react';
import { useDashboard } from '../../store';
import { CHART_WINDOW_MS, windowRate } from '../../store/metrics';
import { maskAgentName } from '../../store/privacy';
import {
  agentIntegrationId, agentRole, contextFromRollup, findRollup, selectAgent, selectAgentSeries,
} from '../../store/selectors';
import {
  AgentRoleTag, ContextMeter, EmptyState, IconButton, MeasuredValue, Panel, QualityBadge, StatusChip, Tag,
  formatCompact, formatPercent,
} from '../../components/ui';
import { LineChart } from '../../components/charts';
import { navigate } from '../../app/router';
import { PanelPinMenu, type PanelPlacement } from './PanelPin';

const STATUS_LABEL: Readonly<Record<string, string>> = {
  connecting: 'connecting',
  active: 'working',
  awaiting_tool: 'awaiting a tool result',
  awaiting_other_agent: 'waiting for another agent',
  idle: 'idle',
  completed: 'completed',
  blocked: 'blocked',
  failed: 'failed',
  disconnected: 'disconnected',
  unknown: 'unknown',
  stale: 'stale',
};

export const AgentPanel = memo(function AgentPanel({ agentId, placement }: { agentId: string; placement?: PanelPlacement }) {
  const agent = useDashboard((state) => selectAgent(state, agentId));
  const agentIndex = useDashboard((state) => (state.snapshot?.agents ?? []).findIndex((candidate) => candidate.id === agentId));
  const rollup = useDashboard((state) => findRollup(state.snapshot, 'agent', agentId));
  const series = useDashboard((state) => selectAgentSeries(state, agentId));
  const privacyMode = useDashboard((state) => state.privacyMode);
  const snapshot = useDashboard((state) => state.snapshot);
  const agentRoles = useDashboard((state) => state.agentRoles);
  // `null` means settings have not loaded yet: no role chips until then, so a user
  // who configured `none` never sees a default chip flash on screen.
  const roleLabel = agent && agentRoles ? agentRole(agent, agentIntegrationId(snapshot, agent), { agentRoles }) : null;

  if (!agent) {
    return (
      <Panel>
        <EmptyState
          title="Agent unavailable"
          description="This agent is no longer part of the active WorkSession."
          action={<a className="btn" href="/overview">Back to overview</a>}
        />
      </Panel>
    );
  }

  const name = maskAgentName(agent.name, Math.max(agentIndex, 0), privacyMode);
  const status = agent.effectiveStatus ?? agent.status;
  const activity = status === 'stale' ? undefined : agent.activity;
  const role = agent.role ?? agent.model ?? agent.provider ?? 'Agent';
  const initials = name.trim().slice(0, 2);
  const context = contextFromRollup(rollup);
  const latestTime = series.length ? (series[series.length - 1]?.t ?? 0) : 0;
  const recent = latestTime > 0
    ? series.filter((point) => point.t >= latestTime - CHART_WINDOW_MS)
    : series;
  // Each point is the tokens seen in one second, and a single turn can land its whole
  // prompt in one bucket, so the headline is the mean over the minute, not the last bucket.
  const { rate: currentRate, deltaPercent } = windowRate(recent, latestTime);
  const rateQuality = rollup?.tokensPerSecond.quality ?? (recent.length ? 'derived' : 'unavailable');

  function open(): void {
    navigate(`/agents/${encodeURIComponent(agentId)}`);
  }

  return (
    <Panel className="agent-panel" ariaLabel={`Agent ${name}`} onActivate={open}>
      <div className="agent-head">
        <div className="agent-avatar" aria-hidden="true">{privacyMode ? 'A' : initials}</div>
        <div className="agent-identity grow">
          <span className="agent-name-row">
            <a className="agent-name truncate" href={`/agents/${encodeURIComponent(agentId)}`} onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              open();
            }}>{name}</a>
            {roleLabel ? <AgentRoleTag role={roleLabel} title={`${roleLabel} role`} /> : null}
            {placement?.pinned ? <Tag tone="iris" title="Pinned to this slot">Pinned</Tag> : null}
          </span>
          <span className="agent-role truncate">{role}</span>
        </div>
        <StatusChip status={status} />
        {placement ? <PanelPinMenu {...placement} target={{ kind: 'agent', id: agentId }} name={name} /> : null}
        <IconButton
          label={`Open ${name} details`}
          size="sm"
          onClick={(event) => {
            event.stopPropagation();
            open();
          }}
        >
          <ArrowUpRight size={16} aria-hidden="true" />
        </IconButton>
      </div>

      <div className="agent-status-row">
        <Activity size={14} aria-hidden="true" />
        <span className="truncate">
          Status: <strong>{activity ?? STATUS_LABEL[status] ?? status}</strong>
        </span>
      </div>

      <div className="agent-metrics">
        <div className="metric-block">
          <span className="metric-label">Tokens/s · last 1 min</span>
          <span className="metric-value">
            <MeasuredValue
              value={currentRate}
              format={formatCompact}
              unit="t/s"
              unavailableReason="No throughput samples in this session"
            />
            {deltaPercent !== null ? (
              <span className="metric-delta" data-direction={deltaPercent > 0 ? 'up' : deltaPercent < 0 ? 'down' : 'flat'}>
                {deltaPercent >= 0 ? '+' : ''}{formatPercent(deltaPercent)}
              </span>
            ) : null}
            <QualityBadge quality={rateQuality} />
          </span>
        </div>

        <div className="metric-block">
          <span className="metric-label">Tokens</span>
          <span className="metric-value">
            <MeasuredValue value={rollup?.totalTokens.value} format={formatCompact} unavailableReason="Token totals are not reported for this agent" />
            <QualityBadge
              quality={rollup?.totalTokens.quality ?? 'unavailable'}
              {...(rollup?.totalTokens.asOf === undefined ? {} : { asOf: rollup.totalTokens.asOf })}
            />
          </span>
          <div className="agent-context">
            <ContextMeter
              used={context?.used}
              max={context?.max}
              label="Context usage"
              {...(context ? { quality: context.quality } : {})}
            />
          </div>
        </div>
      </div>

      <div className="agent-chart">
        <LineChart
          points={recent}
          label={`${name} tokens per second, last minute`}
          height={60}
          tone="iris"
          unit="t/s"
          summary="window-rate"
          fill
        />
      </div>
    </Panel>
  );
});
