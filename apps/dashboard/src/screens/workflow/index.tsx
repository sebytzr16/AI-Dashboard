import { Bot, MessageSquare, Radio, Sparkles, Upload, Users } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  AgentInstance, Connection, Measured, MetricRollup, Plan, Project, Task, ToolIntegration, Worktree,
} from '@aidash/contracts';
import { useDashboard } from '../../store';
import { CHART_WINDOW_MS, METRIC_NAMES, seriesKey, windowRate, workSessionRate } from '../../store/metrics';
import {
  connectionPill, contextFromRollup, isBusyStatus, selectWorkSessionSeries,
} from '../../store/selectors';
import { selectAlertItems } from '../../app/alerts';
import { navigate } from '../../app/router';
import { requestReconnect } from '../../net/stream';
import {
  EmptyState, MeasuredValue, Panel, QualityBadge, SkeletonPanel, StatusChip, Tag,
  formatCompact, formatPercent,
} from '../../components/ui';
import { HostUnreachableState, NoAgentsState } from '../../components/states/EmptyStates';
import {
  AgentContextSummary, AgentEventsPanel, BottleneckBanner, GitPanel, RelationshipList,
  WorkflowKpiRow, WorkflowProgress, WorkflowTaskList, relationshipRows,
} from './parts';
import type { AgentEventsPanelProps } from './parts';
import { AgentTrend } from './AgentTrend';
import { ImportedPlansPanel } from './ImportedPlans';
import { PlanImportDialog } from './PlanImportDialog';
import { requestPlans } from './planImport';
import {
  agentMaskIndex, bottleneckFromTimes, countStages, currentTaskFor, displayTaskTitle, gitView, inProjectScope,
  lastTenMinutes, maskedAgentName, observedTaskProgress, pickBusiestAgent, relationshipTree, reviewerIds,
  selectBlockedTaskTimes, seriesDelta, totalChange, workflowTotals,
} from './helpers';
import type { StageKey } from './helpers';
import { useNow } from '../settings/useNow';
import './workflow.css';

const EMPTY_AGENTS: readonly AgentInstance[] = [];
const EMPTY_TASKS: readonly Task[] = [];
const EMPTY_ROLLUPS: readonly MetricRollup[] = [];
const EMPTY_WORKTREES: readonly Worktree[] = [];
const EMPTY_PROJECTS: readonly Project[] = [];
const EMPTY_CONNECTIONS: readonly Connection[] = [];
const EMPTY_INTEGRATIONS: readonly ToolIntegration[] = [];

function deltaDirection(value: number | null): 'up' | 'down' | 'flat' {
  if (value === null || value === 0) return 'flat';
  return value > 0 ? 'up' : 'down';
}

/** Events feed subscriber isolated so a live event batch does not re-render the screen. */
function AgentEventsSection(props: Omit<AgentEventsPanelProps, 'events'>) {
  const events = useDashboard((state) => state.events);
  return <AgentEventsPanel events={events} {...props} />;
}

export function Workflow() {
  const agentsAll = useDashboard((state) => state.snapshot?.agents ?? EMPTY_AGENTS);
  const tasksAll = useDashboard((state) => state.snapshot?.tasks ?? EMPTY_TASKS);
  const rollups = useDashboard((state) => state.snapshot?.rollups ?? EMPTY_ROLLUPS);
  const worktrees = useDashboard((state) => state.snapshot?.worktrees ?? EMPTY_WORKTREES);
  // Same selector as the header bell and the alerts drawer, so the tile and badge agree.
  const alertItems = useDashboard(selectAlertItems);
  const projects = useDashboard((state) => state.snapshot?.projects ?? EMPTY_PROJECTS);
  const connections = useDashboard((state) => state.snapshot?.connections ?? EMPTY_CONNECTIONS);
  const integrations = useDashboard((state) => state.snapshot?.integrations ?? EMPTY_INTEGRATIONS);
  const workSession = useDashboard((state) => state.snapshot?.workSession ?? null);
  const hasSnapshot = useDashboard((state) => state.snapshot !== null);
  const snapshotAsOf = useDashboard((state) => state.snapshot?.asOf ?? null);
  const snapshotMode = useDashboard((state) => state.snapshot?.mode ?? null);
  const seriesIndex = useDashboard((state) => state.series);
  const privacyMode = useDashboard((state) => state.privacyMode);
  const connection = useDashboard((state) => state.connection);
  const globalProjectId = useDashboard((state) => state.projectId);
  const blockedSince = useDashboard(useShallow(selectBlockedTaskTimes));
  const sessionRateSeries = useDashboard((state) => selectWorkSessionSeries(state, METRIC_NAMES.tokensPerSecond));

  const [pickedAgentId, setPickedAgentId] = useState<string | null>(null);
  const [stage, setStage] = useState<StageKey | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [plans, setPlans] = useState<readonly Plan[]>([]);
  const [plansError, setPlansError] = useState<string | null>(null);
  const [plansRefresh, setPlansRefresh] = useState(0);

  useEffect(() => {
    let cancelled = false;
    requestPlans()
      .then((response) => {
        if (cancelled) return;
        setPlans(response.plans);
        setPlansError(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setPlansError(error instanceof Error && error.message.length > 0
          ? error.message
          : 'Imported plans could not be loaded.');
      });
    return () => { cancelled = true; };
  }, [plansRefresh]);

  const agents = useMemo(() => (
    globalProjectId !== null
      ? agentsAll.filter((agent) => agent.projectId === globalProjectId)
      : [...agentsAll]
  ), [agentsAll, globalProjectId]);

  const tasks = useMemo(
    () => tasksAll.filter((task) => inProjectScope(task.projectId, globalProjectId)),
    [tasksAll, globalProjectId],
  );

  const counts = useMemo(() => countStages(tasks, agents), [tasks, agents]);
  const progress = useMemo(() => observedTaskProgress(tasks), [tasks]);
  const maskIndex = useMemo(() => agentMaskIndex(agentsAll), [agentsAll]);
  const totals = useMemo(
    () => workflowTotals({ rollups, workSession }, agents, globalProjectId),
    [rollups, workSession, agents, globalProjectId],
  );
  const busiestAgentId = useMemo(
    () => pickBusiestAgent(agents, rollups),
    [agents, rollups],
  );
  const selectedAgentId = pickedAgentId !== null && agents.some((agent) => agent.id === pickedAgentId)
    ? pickedAgentId
    : busiestAgentId;
  const selectedAgent = selectedAgentId === null
    ? null
    : agents.find((agent) => agent.id === selectedAgentId) ?? null;

  const selectedRollup = useMemo(() => {
    if (selectedAgentId === null) return null;
    return rollups.find(
      (rollup) => rollup.scope.kind === 'agent' && rollup.scope.id === selectedAgentId,
    ) ?? null;
  }, [rollups, selectedAgentId]);
  const rateSeries = useMemo(
    () => (selectedAgentId === null
      ? []
      : seriesIndex[seriesKey('agent', selectedAgentId, METRIC_NAMES.tokensPerSecond)] ?? []),
    [seriesIndex, selectedAgentId],
  );
  const totalSeries = useMemo(
    () => (selectedAgentId === null
      ? []
      : seriesIndex[seriesKey('agent', selectedAgentId, METRIC_NAMES.totalTokens)] ?? []),
    [seriesIndex, selectedAgentId],
  );
  const recentRate = useMemo(() => lastTenMinutes(rateSeries), [rateSeries]);
  const rateDelta = useMemo(() => seriesDelta(recentRate), [recentRate]);
  // Anchor the last-minute rate to the wall clock (ticking via useNow) so an
  // agent that stops emitting ages out instead of freezing at its last sample.
  const now = useNow(1000);
  const minuteRate = useMemo(() => {
    const lastT = rateSeries[rateSeries.length - 1]?.t ?? 0;
    if (lastT <= 0 || now - lastT > CHART_WINDOW_MS) {
      return { rate: null, deltaPercent: null, peak: null };
    }
    return windowRate(rateSeries, Math.max(now, lastT));
  }, [rateSeries, now]);
  const tokenChange = useMemo(() => totalChange(lastTenMinutes(totalSeries)), [totalSeries]);
  const context = contextFromRollup(selectedRollup);

  const currentTask = selectedAgent ? currentTaskFor(selectedAgent, tasks) : undefined;
  const currentTaskTitle = currentTask
    ? displayTaskTitle(currentTask.title, privacyMode, selectedAgent?.name ?? null)
    : null;

  const worktree = selectedAgent?.worktreeId
    ? worktrees.find((candidate) => candidate.id === selectedAgent.worktreeId)
    : currentTask?.worktreeId
      ? worktrees.find((candidate) => candidate.id === currentTask.worktreeId)
      : undefined;
  const worktreeIndex = worktree ? worktrees.findIndex((candidate) => candidate.id === worktree.id) : -1;
  const git = gitView(worktree ?? null, privacyMode, Math.max(worktreeIndex, 0));

  const nodes = useMemo(() => relationshipTree(agents), [agents]);
  const relationshipCount = useMemo(() => relationshipRows(nodes).length, [nodes]);
  const reviewers = useMemo(() => reviewerIds(tasks), [tasks]);
  const hint = useMemo(() => bottleneckFromTimes(tasks, blockedSince), [tasks, blockedSince]);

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
        <SkeletonPanel label="Loading workflow" />
      </div>
    );
  }

  const activeAlerts = alertItems.filter((alert) => inProjectScope(alert.projectId, globalProjectId));
  const warningAlerts = activeAlerts.filter((alert) => alert.severity !== 'info').length;
  const activeAgents = agents.filter((agent) => isBusyStatus(agent.effectiveStatus ?? agent.status)).length;
  const reviewTasks = tasks.filter((task) => task.status === 'reviewing').length;
  const selectedName = selectedAgent
    ? maskedAgentName(selectedAgent, maskIndex, privacyMode)
    : null;
  // Every WorkSession tokens/s tile reads the same trailing-minute mean; the host
  // rollup only fills in when the throughput series is empty.
  const sessionRate = workSessionRate(
    sessionRateSeries,
    globalProjectId === null ? totals.tokensPerSecond.value : null,
  );
  const scopedTotals = totals;
  const pill = connectionPill(connection, snapshotMode);
  const tokensPerSecond: Measured<number> = globalProjectId !== null
    ? scopedTotals.tokensPerSecond
    : sessionRate.windowed
      ? { value: sessionRate.value, quality: 'derived' }
      : scopedTotals.tokensPerSecond;

  function openChat(agentId: string): void {
    navigate(`/agents/${encodeURIComponent(agentId)}?tab=chat`);
  }

  return (
    <div className="page workflow-page wf-fill">
      <header className="page-header wf-header">
        <h1 className="page-title">Workflow</h1>
        <Tag tone={pill.status === 'demo' ? 'iris' : pill.status === 'connected' ? 'mint' : 'amber'}>
          <Radio size={12} aria-hidden="true" />
          {pill.label}
        </Tag>
        <p
          className="page-subtitle wf-header-subtitle truncate"
          title="Task pipeline, agent relationships and worktree changes for the current WorkSession."
        >
          Task pipeline, agent relationships and worktree changes for the current WorkSession.
        </p>
        <button
          type="button"
          className="btn btn-quiet xs wf-import-button"
          onClick={() => setImportOpen(true)}
        >
          <Upload size={14} aria-hidden="true" /> Import plan
        </button>
      </header>

      {agentsAll.length === 0 ? (
        <NoAgentsState
          snapshotConnections={connections}
          snapshotIntegrations={integrations}
          projects={projects}
          onOpenSettings={() => navigate('/settings')}
        />
      ) : (
        <>
          <WorkflowKpiRow
            activeAgents={activeAgents}
            configuredAgents={agents.length}
            totalTokens={scopedTotals.totalTokens}
            tokensPerSecond={tokensPerSecond}
            activeAlerts={activeAlerts.length}
            warningAlerts={warningAlerts}
            reviewTasks={reviewTasks}
          />

          <WorkflowProgress
            counts={counts}
            selected={stage}
            onSelect={setStage}
            pill={pill}
            evidence={progress}
          />

          <BottleneckBanner hint={hint} />

          {/*
            Pairing wrapper: `display: contents` below 1600px, a 2-column grid
            above. DOM order matches the >=1600px visual order (primary first);
            workflow.css re-orders Tasks ahead of it below 1600px.
          */}
          <div className="wf-grid">
            <div className="wf-primary">
              <Panel
                className="wf-agent-card"
                title={(
                  <span className="wf-agent-title">
                    <span className="wf-avatar" aria-hidden="true"><Bot size={18} /></span>
                    <span className="truncate" title={selectedName ?? 'No agent selected'}>{selectedName ?? 'No agent selected'}</span>
                  </span>
                )}
                subtitle={selectedAgent
                  ? selectedAgent.role ?? selectedAgent.model ?? selectedAgent.provider ?? 'Agent'
                  : 'Tap an agent to inspect it'}
                badge={selectedAgent ? (
                  <StatusChip
                    status={selectedAgent.status}
                    {...(selectedAgent.activity ? { label: selectedAgent.activity } : {})}
                  />
                ) : null}
                actions={selectedAgent ? (
                  <button type="button" className="btn btn-quiet xs" onClick={() => openChat(selectedAgent.id)}>
                    <MessageSquare size={14} aria-hidden="true" /> Open chat
                  </button>
                ) : null}
              >
                {!selectedAgent ? (
                  <EmptyState
                    title="No agent selected"
                    description="Pick an agent from the task list or the relationship list to see its throughput, context and worktree."
                    icon={<Users size={20} />}
                  />
                ) : (
                  <div className="wf-agent-body">
                    <div className="wf-agent-meta">
                      <div className="wf-agent-meta-item">
                        <span className="metric-label">Worktree</span>
                        <span className="truncate">
                          {git?.branch ? <Tag tone="iris" title={git.branch}>{git.branch}</Tag> : <span className="faint">—</span>}
                        </span>
                      </div>
                      <div className="wf-agent-meta-item">
                        <span className="metric-label">Current task</span>
                        <span
                          className="truncate"
                          {...(privacyMode || currentTask === undefined ? {} : { title: currentTask.title })}
                        >
                          {currentTaskTitle ?? 'No task reported'}
                        </span>
                      </div>
                    </div>

                    <div className="wf-agent-stats">
                      <div className="metric-block">
                        <span className="metric-label">Tokens/s · last 1 min</span>
                        <span className="metric-value">
                          <MeasuredValue
                            value={minuteRate.rate ?? selectedRollup?.tokensPerSecond.value ?? null}
                            format={formatCompact}
                            unit="t/s"
                            unavailableReason="No throughput samples in this window"
                          />
                          {minuteRate.deltaPercent !== null ? (
                            <span className="metric-delta" data-direction={deltaDirection(minuteRate.deltaPercent)}>
                              {minuteRate.deltaPercent >= 0 ? '+' : ''}{formatPercent(minuteRate.deltaPercent)}
                            </span>
                          ) : null}
                        </span>
                      </div>
                      <div className="metric-block">
                        <span className="metric-label">Tokens total</span>
                        <span className="metric-value">
                          <MeasuredValue
                            value={tokenChange.current ?? selectedRollup?.totalTokens.value ?? null}
                            format={formatCompact}
                            unavailableReason="Token totals are not reported for this agent"
                          />
                          {tokenChange.delta !== null ? (
                            <span className="metric-delta" data-direction={deltaDirection(tokenChange.delta)}>
                              {tokenChange.delta >= 0 ? '+' : ''}{formatCompact(tokenChange.delta)}
                              {tokenChange.percent !== null ? ` (${formatPercent(tokenChange.percent)})` : ''}
                            </span>
                          ) : null}
                          <QualityBadge
                            quality={selectedRollup?.totalTokens.quality ?? 'unavailable'}
                            {...(selectedRollup?.totalTokens.asOf === undefined ? {} : { asOf: selectedRollup.totalTokens.asOf })}
                          />
                        </span>
                      </div>
                    </div>

                    <AgentContextSummary context={context} />

                    <div className="wf-agent-chart">
                      <div className="agent-chart-head">
                        <span>Tokens/s · last 1 min</span>
                        <span>
                          Busiest second: <MeasuredValue value={minuteRate.peak} format={formatCompact} unit="tokens" unavailableReason="No throughput samples in this window" />
                        </span>
                      </div>
                      <AgentTrend
                        points={recentRate}
                        label={`${selectedName ?? 'Agent'} tokens per second, last minute`}
                      />
                    </div>
                  </div>
                )}
              </Panel>

              <GitPanel data={git} />
            </div>

            <WorkflowTaskList
              tasks={tasks}
              agents={agents}
              worktrees={worktrees}
              privacyMode={privacyMode}
              maskIndex={maskIndex}
              selectedAgentId={selectedAgentId}
              stage={stage}
              onSelectAgent={setPickedAgentId}
              onClearStage={() => setStage(null)}
            />

            <Panel
              className="wf-relationships"
              title="Agent relationships"
              subtitle="Built from reported parent/child links; flat agents stay flat"
              collapsible={{ storageKey: 'workflow.relationships', total: relationshipCount }}
            >
              <RelationshipList
                nodes={nodes}
                privacyMode={privacyMode}
                maskIndex={maskIndex}
                selectedAgentId={selectedAgentId}
                reviewerAgentIds={reviewers}
                onSelectAgent={setPickedAgentId}
              />
            </Panel>
          </div>

          {selectedAgentId ? (
            <AgentEventsSection
              agentId={selectedAgentId}
              agents={agentsAll}
              worktrees={worktrees}
              privacyMode={privacyMode}
              maskIndex={maskIndex}
              pill={pill}
            />
          ) : (
            <Panel className="wf-events" title="Agent Events" collapsible={{ storageKey: 'workflow.agent-events' }}>
              <EmptyState title="No agent selected" description="Select an agent to see its chronological events." />
            </Panel>
          )}
        </>
      )}

      <ImportedPlansPanel
        plans={plans}
        error={plansError}
        onImport={() => setImportOpen(true)}
      />

      <PlanImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onSaved={() => setPlansRefresh((value) => value + 1)}
      />
    </div>
  );
}
