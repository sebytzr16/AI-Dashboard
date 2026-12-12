import { useEffect, useMemo, useState } from 'react';
import type { RefCallback } from 'react';
import { DEFAULT_OVERVIEW_PANEL_COUNT } from '@aidash/contracts';
import { useDashboard } from '../../store';
import { maskAgentName } from '../../store/privacy';
import { resolvePanelsState, selectLiveOverflow } from '../../store/selectors';
import { navigate } from '../../app/router';
import { requestReconnect } from '../../net/stream';
import { SkeletonPanel } from '../../components/ui';
import { HostUnreachableState, NoAgentsState } from '../../components/states/EmptyStates';
import { AgentPanel } from './AgentPanel';
import { GroupPanel } from './GroupPanel';
import { ProjectsOverview } from './ProjectsOverview';
import { RecentlyFinished } from './RecentlyFinished';
import { scopeSnapshotToProject } from './projects';
import { StatRow } from './StatRow';
import { TimelineStrip } from './TimelineStrip';
import { useOverviewFit } from './useOverviewFit';
import { AddPanelTile } from './PanelPin';
import './overview.css';

function OverviewSkeleton({ rootRef }: { rootRef: RefCallback<HTMLDivElement> }) {
  return (
    <div className="page overview-fit overview-fit-message" aria-busy="true" ref={rootRef}>
      <div className="stat-grid overview-stats" aria-hidden="true">
        <SkeletonPanel label="Loading summary" />
        <SkeletonPanel label="Loading summary" />
        <SkeletonPanel label="Loading summary" />
      </div>
      <div className="overview-panels" aria-hidden="true" data-filled="2">
        <SkeletonPanel label="Loading panel" />
        <SkeletonPanel label="Loading panel" />
      </div>
    </div>
  );
}

export function Overview() {
  const snapshot = useDashboard((state) => state.snapshot);
  const connection = useDashboard((state) => state.connection);
  const configuredPanels = useDashboard((state) => state.configuredPanels);
  const overviewPanelCount = useDashboard((state) => state.overviewPanelCount) ?? DEFAULT_OVERVIEW_PANEL_COUNT;
  const agentRoles = useDashboard((state) => state.agentRoles);
  const panelSelection = useDashboard((state) => state.panelSelection);
  const projectId = useDashboard((state) => state.projectId);
  const privacyMode = useDashboard((state) => state.privacyMode);
  const [selectionTick, setSelectionTick] = useState(0);
  const { rootRef, landscape } = useOverviewFit<HTMLDivElement>();
  const scopedSnapshot = useMemo(
    () => (snapshot ? scopeSnapshotToProject(snapshot, projectId) : null),
    [snapshot, projectId],
  );
  const hasData = Boolean(snapshot && (
    snapshot.agents.length > 0 ||
    snapshot.groups.length > 0 ||
    snapshot.recentEvents.length > 0 ||
    snapshot.rollups.length > 0
  ));

  // Hysteresis needs the clock to advance, but a pending challenger is the only
  // reason to repaint between snapshots; the 1 Hz tick matches the chart cadence.
  const pendingChallenges = panelSelection ? Object.keys(panelSelection.challenges).length > 0 : false;
  useEffect(() => {
    if (!pendingChallenges) return;
    const timer = window.setInterval(() => setSelectionTick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [pendingChallenges]);
  const resolved = useMemo(
    // Before settings load, `agentRoles` is null; an empty map gives neutral ordering
    // instead of applying the built-in defaults and reordering once saved roles arrive.
    () => resolvePanelsState(
      scopedSnapshot,
      configuredPanels,
      agentRoles ?? {},
      panelSelection,
      Date.now(),
      overviewPanelCount,
    ),
    [scopedSnapshot, configuredPanels, agentRoles, panelSelection, selectionTick, overviewPanelCount],
  );
  const panels = resolved.panels;
  useEffect(() => {
    if (JSON.stringify(resolved.selection) !== JSON.stringify(panelSelection)) {
      useDashboard.getState().setPanelSelection(resolved.selection);
    }
  }, [resolved.selection, panelSelection]);
  // Empty slots collapse into one add-panel placeholder so filled panels can span.
  // Only kinds this screen renders count as filled: a configured project/connection/
  // runtimeSession panel falls through to AddPanelTile, so it must not claim a slot
  // (its placeholder would otherwise widen the grid on its own).
  const filledPanels = panels.filter(
    (panel) => panel.target?.kind === 'agent' || panel.target?.kind === 'group',
  );

  const freeSlot = panels.find(
    (panel) => panel.target?.kind !== 'agent' && panel.target?.kind !== 'group',
  )?.slot ?? null;

  // Live agents that no panel represents; the drawer route does not exist yet, so
  // this stays a plain text line instead of a link.
  const overflow = selectLiveOverflow(scopedSnapshot, panels);
  const projectEmpty = projectId !== null && (scopedSnapshot?.agents.length ?? 0) === 0;

  if (connection === 'disconnected' || connection === 'reconnecting') {
    return (
      <div className="page overview-fit overview-fit-message" ref={rootRef}>
        <HostUnreachableState
          connection={connection}
          asOf={snapshot?.asOf ?? null}
          onRetry={requestReconnect}
        />
      </div>
    );
  }

  if (!snapshot) {
    return <OverviewSkeleton rootRef={rootRef} />;
  }

  if (!hasData) {
    return (
      <div className="page overview-fit overview-fit-message" ref={rootRef}>
        <NoAgentsState
          snapshotConnections={snapshot.connections}
          snapshotIntegrations={snapshot.integrations}
          projects={snapshot.projects}
          onOpenSettings={() => navigate('/settings')}
        />
      </div>
    );
  }

  return (
    <div className="page overview-fit" ref={rootRef}>
      <StatRow compact />
      <ProjectsOverview />
      <div
        className="overview-panels"
        aria-label="Monitoring panels"
        data-filled={filledPanels.length}
        data-count={overviewPanelCount}
      >
        {filledPanels.map((panel) => {
          const placement = { slot: panel.slot, pinned: panel.pinned };
          if (panel.target?.kind === 'agent') {
            return <AgentPanel key={`slot-${panel.slot}`} agentId={panel.target.id} placement={placement} />;
          }
          if (panel.target?.kind === 'group') {
            return <GroupPanel key={`slot-${panel.slot}`} groupId={panel.target.id} placement={placement} />;
          }
          return null;
        })}
        {freeSlot ? <AddPanelTile key="add-panel" slot={freeSlot} /> : null}
      </div>
      <RecentlyFinished snapshot={scopedSnapshot} privacyMode={privacyMode} />
      {overflow.count > 0 ? (
        <p className="overview-overflow xs muted" role="note">
          {`${overflow.count} more active agent${overflow.count === 1 ? '' : 's'}`}
          {overflow.agents.length > 0
            ? `: ${overflow.agents.slice(0, 6).map((agent) => maskAgentName(
                agent.name,
                Math.max(snapshot.agents.findIndex((candidate) => candidate.id === agent.id), 0),
                privacyMode,
              )).join(', ')}`
            : ''}
        </p>
      ) : projectEmpty ? (
        <p className="overview-overflow xs muted" role="note">
          No agents observed in this project. Choose All projects to see every agent.
        </p>
      ) : (
        <p className="overview-overflow xs muted" role="note">No other live agents</p>
      )}
      <TimelineStrip maxRows={landscape ? 6 : 4} />
    </div>
  );
}
