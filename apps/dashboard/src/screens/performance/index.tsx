import { Radio } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AgentInstance, Connection, MetricRollup, Project, ToolIntegration } from '@aidash/contracts';
import { useDashboard } from '../../store';
import { maskAgentName } from '../../store/privacy';
import { connectionPill, projectDisplayName, selectWorkSessionCostSample, selectWorkSessionSeries } from '../../store/selectors';
import { METRIC_NAMES, workSessionRate } from '../../store/metrics';
import { navigate } from '../../app/router';
import { requestReconnect } from '../../net/stream';
import { EmptyState, Panel, SkeletonPanel, Tag } from '../../components/ui';
import { HostUnreachableState, NoAgentsState } from '../../components/states/EmptyStates';
import {
  ContextOccupancyPanel, LatencyPanel, PerformanceFilterBar, PerformanceKpiRow, QuotaPanel,
  ResourcesPanel, TokenBreakdownPanel, PERFORMANCE_WIDE_MIN_WIDTH, useWideViewport,
} from './parts';
import type { ChipOption, Period } from './parts';
import { SPEED_COLLAPSED_CHARTS, SpeedSeriesPanel } from './SpeedSeriesPanel';
import { TokenUsagePanel } from '../usage/TokenUsagePanel';
import {
  EMPTY_FILTERS, RATE_LABEL, RATE_TITLE, SPEED_GRID_COLUMNS_LANDSCAPE, SPEED_GRID_COLUMNS_PORTRAIT,
  SPEED_GRID_ROWS, agentTokenShares, breakdownBy, contextRows, costSampleForScope, filterAgents,
  filterSummaryText, hasActiveFilters, historyRetentionOn, latestResources, performanceTotals, projectOption,
  projectScopedAgents, quotaRows, rateMeasurement, scopedSeriesRate, selectResourceEvents, speedSeries,
  timingValues, uniqueSorted,
} from './helpers';
import type { PerfTotals, PerfValue, PerformanceFilters, RateMeasurement } from './helpers';
import './performance.css';

const EMPTY_AGENTS: readonly AgentInstance[] = [];
const EMPTY_ROLLUPS: readonly MetricRollup[] = [];
const EMPTY_PROJECTS: readonly Project[] = [];
const EMPTY_CONNECTIONS: readonly Connection[] = [];
const EMPTY_INTEGRATIONS: readonly ToolIntegration[] = [];

/** Freshness ticks so resource rows stop claiming to be live without new events. */
function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function RateBadge({ rate }: { rate: RateMeasurement }) {
  const tone = rate === 'streaming' ? 'mint' : rate === 'average' || rate === 'series' ? 'cyan' : 'neutral';
  return (
    <Tag tone={tone} title={RATE_TITLE[rate]}>
      {RATE_LABEL[rate]}
    </Tag>
  );
}

/**
 * Resource rows are isolated in their own subscriber so event batches that carry no
 * hardware sample do not rebuild the KPI row, bars or time series on this screen.
 */
function ResourcesSection({ agents }: { agents: readonly AgentInstance[] }) {
  const resourceEvents = useDashboard(selectResourceEvents);
  const now = useNow();
  const agentIds = useMemo(() => new Set(agents.map((agent) => agent.id)), [agents]);
  const rows = useMemo(
    () => latestResources(resourceEvents, 4, agentIds, now),
    [resourceEvents, agentIds, now],
  );
  return <ResourcesPanel rows={rows} />;
}

export function Performance() {
  const agentsAll = useDashboard((state) => state.snapshot?.agents ?? EMPTY_AGENTS);
  const rollups = useDashboard((state) => state.snapshot?.rollups ?? EMPTY_ROLLUPS);
  const projects = useDashboard((state) => state.snapshot?.projects ?? EMPTY_PROJECTS);
  const connections = useDashboard((state) => state.snapshot?.connections ?? EMPTY_CONNECTIONS);
  const integrations = useDashboard((state) => state.snapshot?.integrations ?? EMPTY_INTEGRATIONS);
  const workSession = useDashboard((state) => state.snapshot?.workSession ?? null);
  const asOf = useDashboard((state) => state.snapshot?.asOf ?? null);
  const hasSnapshot = useDashboard((state) => state.snapshot !== null);
  const snapshotAsOf = useDashboard((state) => state.snapshot?.asOf ?? null);
  const snapshotMode = useDashboard((state) => state.snapshot?.mode ?? null);
  const seriesIndex = useDashboard((state) => state.series);
  const sessionRateSeries = useDashboard((state) => selectWorkSessionSeries(state, METRIC_NAMES.tokensPerSecond));
  const privacyMode = useDashboard((state) => state.privacyMode);
  const connection = useDashboard((state) => state.connection);
  const globalProjectId = useDashboard((state) => state.projectId);
  const costSample = useDashboard(selectWorkSessionCostSample);
  const wideLayout = useWideViewport(PERFORMANCE_WIDE_MIN_WIDTH);

  const [filters, setFilters] = useState<PerformanceFilters>(EMPTY_FILTERS);
  const [period, setPeriod] = useState<Period>('session');

  const agentIndex = useMemo(
    () => new Map(agentsAll.map((agent, index) => [agent.id, index])),
    [agentsAll],
  );
  const nameOf = useCallback(
    (agent: AgentInstance, index: number) => maskAgentName(agent.name, agentIndex.get(agent.id) ?? index, privacyMode),
    [agentIndex, privacyMode],
  );

  const agents = useMemo(
    () => filterAgents(agentsAll, globalProjectId, filters),
    [agentsAll, globalProjectId, filters],
  );
  const baseAgents = useMemo(
    () => projectScopedAgents(agentsAll, globalProjectId),
    [agentsAll, globalProjectId],
  );
  const totals = useMemo(
    () => performanceTotals({ rollups, workSession }, agents, filters, globalProjectId),
    [rollups, workSession, agents, filters, globalProjectId],
  );
  // The live speed card is a fixed grid: pick whole rows so the folded "Others"
  // series never leaves an empty cell behind (4 columns landscape, 2 portrait).
  const speedColumns = wideLayout ? SPEED_GRID_COLUMNS_LANDSCAPE : SPEED_GRID_COLUMNS_PORTRAIT;
  const speed = useMemo(
    () => speedSeries(agents, seriesIndex, nameOf, {
      maxSeries: speedColumns * SPEED_GRID_ROWS,
      columns: speedColumns,
    }),
    [agents, seriesIndex, nameOf, speedColumns],
  );

  const providerOptions = useMemo<ChipOption[]>(
    () => uniqueSorted(baseAgents.map((agent) => agent.provider)).map((value) => ({ value, label: value })),
    [baseAgents],
  );
  const modelOptions = useMemo<ChipOption[]>(
    () => uniqueSorted(baseAgents.map((agent) => agent.model)).map((value) => ({ value, label: value })),
    [baseAgents],
  );
  const agentOptions = useMemo<ChipOption[]>(
    () => baseAgents
      .map((agent) => ({ value: agent.id, label: maskAgentName(agent.name, agentIndex.get(agent.id) ?? 0, privacyMode) }))
      .sort((left, right) => left.label.localeCompare(right.label)),
    [baseAgents, agentIndex, privacyMode],
  );
  const projectOptions = useMemo<ChipOption[]>(() => (
    uniqueSorted(baseAgents.map((agent) => agent.projectId)).map((projectId) => (
      projectOption(projectId, projects, privacyMode)
    ))
  ), [baseAgents, projects, privacyMode]);

  const agentIds = useMemo(() => new Set(agents.map((agent) => agent.id)), [agents]);
  const modelRows = useMemo(
    () => breakdownBy(agents, rollups, 'model'),
    [agents, rollups],
  );
  const providerRows = useMemo(
    () => breakdownBy(agents, rollups, 'provider'),
    [agents, rollups],
  );
  const shares = useMemo(
    () => agentTokenShares(agents, rollups),
    [agents, rollups],
  );
  const contexts = useMemo(
    () => contextRows(agents, rollups),
    [agents, rollups],
  );
  const timing = useMemo(
    () => timingValues(rollups, agentIds),
    [rollups, agentIds],
  );
  const quotas = useMemo(
    () => quotaRows(agents, rollups),
    [agents, rollups],
  );

  if (connection === 'disconnected' || connection === 'reconnecting') {
    return (
      <div className="page">
        <HostUnreachableState connection={connection} asOf={snapshotAsOf} onRetry={requestReconnect} />
      </div>
    );
  }

  if (!hasSnapshot) {
    return (
      <div className="page" aria-busy="true">
        <SkeletonPanel label="Loading performance" />
      </div>
    );
  }

  const retention = historyRetentionOn({ workSession });
  const filtered = hasActiveFilters(filters);
  const scoped = filtered || globalProjectId !== null;
  // Every WorkSession tokens/s tile reads the same trailing-minute mean; the host
  // rollup only fills in when the throughput series is empty. A filtered view instead
  // uses the visible agents' latest samples, but only when every in-scope agent
  // reports in the same bucket.
  const sessionRate = workSessionRate(sessionRateSeries);
  const rateValue: PerfValue = scoped
    ? totals.rate.value !== null
      ? totals.rate
      : scopedSeriesRate(agents, seriesIndex)
    : sessionRate.windowed
      ? { value: sessionRate.value, quality: 'derived' }
      : totals.rate.value !== null
        ? totals.rate
        : { value: null, quality: 'unavailable' };
  const displayTotals: PerfTotals = rateValue === totals.rate ? totals : { ...totals, rate: rateValue };
  const rateFromSeries = scoped ? totals.rate.value === null : sessionRate.windowed;
  const rate = rateMeasurement(rateValue, speed.sampleCount > 0, rateFromSeries);
  const pill = connectionPill(connection, snapshotMode);
  const summaryText = filterSummaryText(
    filters,
    agentOptions.find((option) => option.value === filters.agentId)?.label ?? null,
    projectOptions.find((option) => option.value === filters.projectId)?.label ?? null,
  );
  const subtitle = filtered
    ? `${agents.length} of ${agentsAll.length} agents match these filters.`
    : 'Token usage, throughput and context for the current WorkSession.';

  function update(patch: Partial<PerformanceFilters>): void {
    setFilters((current) => ({ ...current, ...patch }));
  }

  return (
    <div className="page performance-page">
      <header className="page-header perf-header">
        <h1 className="page-title">Performance</h1>
        <Tag tone={pill.status === 'demo' ? 'iris' : pill.status === 'connected' ? 'mint' : 'amber'}>
          <Radio size={12} aria-hidden="true" />
          {pill.label}
        </Tag>
        <p className="page-subtitle perf-header-subtitle truncate" title={subtitle}>
          {subtitle}
        </p>
      </header>

      <PerformanceFilterBar
        workSession={workSession}
        period={period}
        onPeriodChange={setPeriod}
        providerOptions={providerOptions}
        modelOptions={modelOptions}
        agentOptions={agentOptions}
        projectOptions={projectOptions}
        filters={filters}
        onFiltersChange={update}
        summary={summaryText}
        onClear={() => setFilters(EMPTY_FILTERS)}
        showClear={filtered}
      />

      {agentsAll.length === 0 ? (
        <NoAgentsState
          snapshotConnections={connections}
          snapshotIntegrations={integrations}
          projects={projects}
          onOpenSettings={() => navigate('/settings')}
        />
      ) : period !== 'session' ? (
        <Panel title={period === 'today' ? 'Today (retained)' : 'History (retained)'}>
          <EmptyState
            title="Retained history is aggregate-only"
            description="Anonymous aggregate history is retained, but this view only shows detailed metrics for the current WorkSession. Switch back to this session to see per-agent usage."
            action={<button type="button" className="btn btn-primary" onClick={() => setPeriod('session')}>This session</button>}
          />
        </Panel>
      ) : (
        <>
          <PerformanceKpiRow
            totals={displayTotals}
            rate={rate}
            costSample={costSampleForScope(scoped, costSample)}
          />

          <div className="perf-panels">
            <Panel
              className="perf-wide"
              title="Live speed"
              subtitle="Tokens per second over the last minute"
              badge={<RateBadge rate={rate} />}
              collapsible={{ storageKey: 'performance.live-speed', total: speed.series.length, limit: SPEED_COLLAPSED_CHARTS }}
            >
              <SpeedSeriesPanel series={speed.series} foldedCount={speed.foldedCount} />
            </Panel>

            <TokenBreakdownPanel
              totals={totals}
              byModel={modelRows}
              byProvider={providerRows}
              shares={shares}
              nameOf={nameOf}
            />

            <TokenUsagePanel
              agents={agentsAll}
              rollups={rollups}
              workSession={workSession}
              nameOf={nameOf}
              projectNameOf={(projectId) => projectDisplayName(projectId, projects, privacyMode)}
              {...(asOf ? { now: Date.parse(asOf) } : {})}
            />

            <ContextOccupancyPanel rows={contexts} nameOf={nameOf} />
            <LatencyPanel
              firstTokenMs={timing.firstTokenMs}
              responseDurationMs={timing.responseDurationMs}
            />
            <QuotaPanel rows={quotas} nameOf={nameOf} />
            <ResourcesSection agents={agents} />
          </div>

          <p className="xs muted">
            {retention
              ? 'History retention is on. Retained values are anonymous aggregates only.'
              : 'History retention is off: only this WorkSession is available.'}
          </p>
        </>
      )}
    </div>
  );
}
