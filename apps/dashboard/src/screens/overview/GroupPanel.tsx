import { Users } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useDashboard } from '../../store';
import { maskAgentName, maskWorktreeLabel } from '../../store/privacy';
import {
  contextFromRollup, findRollup, groupAggregate, isBusyStatus, selectAgent, selectAgentSeries, selectGroup,
} from '../../store/selectors';
import {
  ContextMeter, EmptyState, MeasuredValue, Panel, QualityBadge, StatusChip, Tag, formatCompact,
} from '../../components/ui';
import { Sparkline } from '../../components/charts';
import { windowRate } from '../../store/metrics';
import { PanelPinMenu, type PanelPlacement } from './PanelPin';
import { GROUP_ROW_PITCH, groupRowsForTable } from './helpers';

interface GroupRowProps {
  agentId: string;
  index: number;
}

const GroupRow = memo(function GroupRow({ agentId, index }: GroupRowProps) {
  const agent = useDashboard((state) => selectAgent(state, agentId));
  const rollup = useDashboard((state) => findRollup(state.snapshot, 'agent', agentId));
  const series = useDashboard((state) => selectAgentSeries(state, agentId));
  const privacyMode = useDashboard((state) => state.privacyMode);
  const worktreeId = agent?.worktreeId;
  const worktreeLabel = useDashboard((state) => {
    if (!worktreeId) return null;
    const worktree = state.snapshot?.worktrees.find((candidate) => candidate.id === worktreeId);
    return worktree?.branch.value ?? null;
  });

  if (!agent) return null;
  const name = maskAgentName(agent.name, index, privacyMode);
  const context = contextFromRollup(rollup);
  const rate = windowRate(series, series[series.length - 1]?.t ?? 0).rate ?? rollup?.tokensPerSecond.value ?? null;
  const label = maskWorktreeLabel(worktreeLabel, index, privacyMode);

  return (
    <div className="group-row" role="row">
      <span className="group-cell group-cell-name" role="cell" title={name}>
        <span className="status-dot" data-status={agent.effectiveStatus ?? agent.status} aria-hidden="true" />
        <span className="truncate">{name}</span>
      </span>
      <span className="group-cell group-col-worktree" role="cell">
        {label ? <Tag>{label}</Tag> : <span className="faint">—</span>}
      </span>
      <span className="group-cell" role="cell"><StatusChip status={agent.effectiveStatus ?? agent.status} compact /></span>
      <span className="group-cell group-cell-tokens" role="cell">{formatCompact(rate) ?? '—'}</span>
      <span className="group-cell group-cell-context group-col-context" role="cell">
        {context ? `${Math.round(context.percent)}%` : '—'}
      </span>
      <span className="group-cell group-col-trend" role="cell" aria-hidden="true">
        <Sparkline values={series.map((point) => point.v)} label={`${name} trend`} width={64} height={20} tone="iris" />
      </span>
    </div>
  );
});

export interface GroupPanelProps {
  groupId: string;
  placement?: PanelPlacement;
}

interface GroupTableFit {
  /** Free height of the table after the panel header and the rendered footer. */
  tableHeight: number;
  /** Measured row height plus the table gap. */
  rowPitch: number;
}

/**
 * Content height of a stacked block: the span from its first to its last child.
 * A stretched grid/flex item keeps its content at the top, so its own rect would
 * count the free space as footer and steal a row from the table.
 */
function contentHeight(element: HTMLElement): number {
  const children = Array.from(element.children) as HTMLElement[];
  const first = children[0]?.getBoundingClientRect();
  const last = children[children.length - 1]?.getBoundingClientRect();
  const span = first && last ? last.bottom - first.top : 0;
  return span > 0 ? span : element.getBoundingClientRect().height;
}

export const GroupPanel = memo(function GroupPanel({ groupId, placement }: GroupPanelProps) {
  const group = useDashboard((state) => selectGroup(state, groupId));
  const snapshot = useDashboard((state) => state.snapshot);
  const series = useDashboard((state) => state.series);
  const bodyRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLDivElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const [tableFit, setTableFit] = useState<GroupTableFit | null>(null);

  useEffect(() => {
    const body = bodyRef.current;
    const panel = body?.closest<HTMLElement>('.panel');
    if (!body || !panel) return;

    const measure = (): void => {
      const table = tableRef.current;
      if (!table) return;
      const bodyRect = body.getBoundingClientRect();
      if (bodyRect.height <= 0) return;

      const bodyStyles = window.getComputedStyle(body);
      const bodyGap = Number.parseFloat(bodyStyles.rowGap || bodyStyles.gap) || 0;
      const tableRect = table.getBoundingClientRect();
      const summaryRect = summaryRef.current?.getBoundingClientRect() ?? null;
      // Landscape cells place the summary beside the table; portrait stacks it below.
      const summaryBelow = Boolean(
        summaryRect && summaryRect.height > 0 && summaryRect.top >= tableRect.bottom - 1,
      );
      const footerHeight = summaryBelow && summaryRef.current
        ? contentHeight(summaryRef.current) + bodyGap
        : 0;

      const headHeight = table.querySelector<HTMLElement>('.group-table-head')
        ?.getBoundingClientRect().height ?? 0;
      const tableStyles = window.getComputedStyle(table);
      const rowGap = Number.parseFloat(tableStyles.rowGap || tableStyles.gap) || 0;
      const rowHeight = table.querySelector<HTMLElement>('.group-row')
        ?.getBoundingClientRect().height ?? 0;
      const rowPitch = rowHeight > 0 ? rowHeight + rowGap : GROUP_ROW_PITCH;

      const next: GroupTableFit = {
        tableHeight: Math.round(Math.max(0, bodyRect.height - footerHeight - headHeight - rowGap)),
        rowPitch: Math.round(rowPitch * 10) / 10,
      };
      setTableFit((previous) => (
        previous && previous.tableHeight === next.tableHeight && previous.rowPitch === next.rowPitch
          ? previous
          : next
      ));
    };

    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(panel);
    window.addEventListener('resize', measure);
    document.addEventListener('fullscreenchange', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      document.removeEventListener('fullscreenchange', measure);
    };
    // Re-attach when the group body first mounts (the unavailable state has no body).
  }, [group?.id]);

  // Streamed events replace the snapshot wrapper but leave rollups/groups/agents
  // untouched, so memoize on those identities instead of the wrapper.
  const aggregate = useMemo(
    () => groupAggregate({ snapshot, series }, groupId),
    [snapshot?.rollups, snapshot?.groups, snapshot?.agents, series, groupId],
  );

  const activeCount = useDashboard((state) => {
    if (!state.snapshot) return 0;
    const ids = new Set(state.snapshot.groups.find((candidate) => candidate.id === groupId)?.agentIds ?? []);
    return state.snapshot.agents.filter((agent) => ids.has(agent.id) && isBusyStatus(agent.effectiveStatus ?? agent.status)).length;
  });

  if (!group) {
    return (
      <Panel className="group-panel">
        <EmptyState title="Group unavailable" description="This group is not part of the active WorkSession." />
      </Panel>
    );
  }

  const members = group.agentIds;
  const visibleCount = tableFit
    ? groupRowsForTable(tableFit.tableHeight, members.length, tableFit.rowPitch)
    : groupRowsForTable(null, members.length);
  const visible = members.slice(0, visibleCount);
  const hiddenCount = members.length - visibleCount;

  return (
    <Panel
      className="group-panel"
      title={group.name}
      subtitle="Worker group"
      badge={(
        <>
          {placement?.pinned ? <Tag tone="iris" title="Pinned to this slot">Pinned</Tag> : null}
          <Tag tone="iris">
            <Users size={12} aria-hidden="true" />
            {`${activeCount} active subagent${activeCount === 1 ? '' : 's'}`}
          </Tag>
        </>
      )}
      actions={placement ? <PanelPinMenu {...placement} target={{ kind: 'group', id: groupId }} name={group.name} /> : undefined}
    >
      <div className="group-body" ref={bodyRef}>
        <div className="group-table" role="table" aria-label={`${group.name} subagents`} ref={tableRef}>
          <div className="group-table-head" role="row">
            <span role="columnheader">Subagent</span>
            <span role="columnheader" className="group-col-worktree">Worktree</span>
            <span role="columnheader">Status</span>
            <span role="columnheader" className="group-cell-tokens">Tokens/s</span>
            <span role="columnheader" className="group-col-context group-cell-context">Context</span>
            <span role="columnheader" className="group-col-trend">Trend</span>
          </div>
          {visible.map((agentId, index) => (
            <GroupRow key={agentId} agentId={agentId} index={index} />
          ))}
          {members.length === 0 ? (
            <p className="muted xs">No subagents reported for this group.</p>
          ) : null}
          {hiddenCount > 0 ? (
            <span className="group-more xs" role="note">
              {`+${hiddenCount} more`}
            </span>
          ) : null}
        </div>

        <div className="group-summary" ref={summaryRef}>
          <div className="group-summary-metric">
            <span className="group-summary-label">Group tokens</span>
            <div className="group-summary-value">
              <MeasuredValue value={aggregate.totalTokens.value} format={formatCompact} unavailableReason="No member token totals reported" />
              <QualityBadge quality={aggregate.totalTokens.quality} />
            </div>
          </div>
          <div className="group-summary-metric">
            <span className="group-summary-label">Group tokens/s</span>
            <div className="group-summary-value">
              <MeasuredValue value={aggregate.tokensPerSecond.value} format={formatCompact} unavailableReason="No member throughput reported" />
              <QualityBadge quality={aggregate.tokensPerSecond.quality} />
            </div>
          </div>
          <div className="group-summary-metric">
            <span className="group-summary-label">Group context avg</span>
            <div className="group-summary-value">
              <ContextMeter
                used={aggregate.context?.used}
                max={aggregate.context?.max}
                label=""
                segments={14}
                {...(aggregate.context ? { quality: aggregate.context.quality } : {})}
              />
            </div>
          </div>
        </div>
      </div>
    </Panel>
  );
});
