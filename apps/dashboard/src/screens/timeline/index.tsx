import { Filter, Pause, Play, Search } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { AgentInstance, Connection, NormalizedEvent, Project, Severity, Task, ToolIntegration } from '@aidash/contracts';
import { useDashboard } from '../../store';
import { contextFromRollup, findRollup, isBusyStatus, workSessionRollup } from '../../store/selectors';
import { maskAgentName, maskProjectName } from '../../store/privacy';
import {
  EmptyState, IconButton, MeasuredValue, Panel, QualityBadge, StatTile, Tag,
  formatCompact, formatCurrency, formatDuration,
} from '../../components/ui';
import { HostUnreachableState, NoAgentsState } from '../../components/states/EmptyStates';
import { navigate } from '../../app/router';
import { requestReconnect } from '../../net/stream';
import { Donut } from '../../components/charts/Donut';
import { CHART_COLORS } from '../../components/charts/palette';
import { formatClock24h } from '../../lib/format';
import {
  agentPseudonymIndex, buildPseudonymIndex, projectPseudonymIndex,
} from '../../lib/pseudonyms';
import type { PseudonymIndex } from '../../lib/pseudonyms';
import { EventDetails } from './EventDetails';
import { EventRow } from './EventRow';
import {
  ALL, RANGES, buildTimelineRows, collectTools, defaultFilters, eventsPerMinute, splitByPause,
} from './filters';
import type { RangeKey, TimelineFilters } from './filters';
import { CATEGORY_LABEL, CATEGORY_TONE, EVENT_CATEGORIES, eventCategory, readQueryParam } from './helpers';
import { MinuteChart } from './MinuteChart';
import { useTimelineFit } from './useTimelineFit';
import './timeline.css';

const EMPTY_AGENTS: readonly AgentInstance[] = [];
const EMPTY_TASKS: readonly Task[] = [];
const EMPTY_PROJECTS: readonly Project[] = [];
const EMPTY_CONNECTIONS: readonly Connection[] = [];
const EMPTY_INTEGRATIONS: readonly ToolIntegration[] = [];
const PAGE_SIZE = 128;
const SEVERITIES: readonly Severity[] = ['info', 'warning', 'critical'];

/** One-second tick so ranges and trailing windows expire without new data. */
function useNowMs(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function rangeMinutesFor(key: RangeKey): number | null {
  return RANGES.find((range) => range.key === key)?.minutes ?? null;
}

function rangeLabelFor(key: RangeKey): string {
  return RANGES.find((range) => range.key === key)?.label ?? 'Live';
}

function SidebarAgentRow({ agentId, pseudonyms }: { agentId: string; pseudonyms: PseudonymIndex }) {
  const agent = useDashboard((state) => state.snapshot?.agents.find((candidate) => candidate.id === agentId) ?? null);
  const rollup = useDashboard((state) => findRollup(state.snapshot, 'agent', agentId));
  const privacyMode = useDashboard((state) => state.privacyMode);

  if (!agent) return null;
  const context = contextFromRollup(rollup);
  const name = maskAgentName(agent.name, agentPseudonymIndex(pseudonyms, agent.id), privacyMode);
  const status = agent.effectiveStatus ?? agent.status;
  const active = isBusyStatus(status);

  return (
    <li className="tl-side-agent">
      <span className="status-dot" data-status={status} aria-hidden="true" />
      <span className="tl-side-agent-name truncate" title={name}>{name}</span>
      <span className="tl-side-agent-status">{active ? 'Active' : status}</span>
      {context ? (
        <span className="tl-side-agent-context" aria-label={`Context ${Math.round(context.percent)} percent`}>
          {`${Math.round(context.percent)}%`}
        </span>
      ) : (
        <span className="tl-side-agent-context" data-unknown="true" aria-label="Context not available">—</span>
      )}
    </li>
  );
}

function TimelineSidebar() {
  const snapshot = useDashboard((state) => state.snapshot);
  const privacyMode = useDashboard((state) => state.privacyMode);
  const rollup = useDashboard(workSessionRollup);
  const nowMs = useNowMs();
  const agents = useMemo(() => snapshot?.agents ?? EMPTY_AGENTS, [snapshot]);
  const tasks = useMemo(() => snapshot?.tasks ?? EMPTY_TASKS, [snapshot]);
  const pseudonyms = useMemo(() => buildPseudonymIndex(snapshot), [snapshot]);

  const session = snapshot?.workSession ?? null;
  const startedAt = session ? Date.parse(session.startedAt) : Number.NaN;
  const elapsed = Number.isFinite(startedAt) ? formatDuration(nowMs - startedAt) : null;
  const done = tasks.filter((task) => task.status === 'completed').length;
  const total = tasks.length;
  const cost = rollup?.cost.value ?? null;

  return (
    <>
      <Panel title="Work session" className="tl-session">
        {session ? (
          <div className="stack">
            <div className="row">
              <Tag tone={session.status === 'active' ? 'mint' : session.status === 'closing' ? 'amber' : 'neutral'}>
                {session.status === 'active' ? 'Active' : session.status === 'closing' ? 'Closing' : 'Closed'}
              </Tag>
              <span className="xs muted truncate" title={session.id}>
                Started {Number.isFinite(startedAt) ? formatClock24h(session.startedAt) : '—'}
              </span>
            </div>
            <div className="tl-session-elapsed">
              <span className="tl-session-label">Elapsed</span>
              <span className="tl-session-value">{elapsed ?? '—'}</span>
            </div>
          </div>
        ) : (
          <p className="muted small">No active WorkSession.</p>
        )}
      </Panel>

      <Panel title="Agents" subtitle={`${agents.length} observed`} className="tl-agents">
        {agents.length === 0 ? (
          <p className="muted small">No agents detected yet.</p>
        ) : (
          <ul className="tl-side-agent-list">
            {agents.map((agent) => <SidebarAgentRow key={agent.id} agentId={agent.id} pseudonyms={pseudonyms} />)}
          </ul>
        )}
        <p className="xs faint tl-side-note">
          {privacyMode ? 'Names masked by privacy mode.' : 'Context bars use reported token capacity only.'}
        </p>
      </Panel>

      <div className="tl-overview" aria-label="System overview">
        <StatTile
          label="Session tokens"
          value={(
            <MeasuredValue
              value={rollup?.totalTokens.value}
              format={formatCompact}
              unavailableReason="Token totals are not reported by this source"
            />
          )}
          meta={(
            <QualityBadge
              quality={rollup?.totalTokens.quality ?? 'unavailable'}
              {...(rollup?.totalTokens.asOf === undefined ? {} : { asOf: rollup.totalTokens.asOf })}
            />
          )}
        />
        <StatTile
          label="Estimated cost"
          value={(
            <MeasuredValue
              value={cost?.amount ?? null}
              format={(value) => formatCurrency(value, cost?.currency) ?? '—'}
              unavailableReason="No pricing data for this source"
            />
          )}
          meta={(
            <QualityBadge
              quality={rollup?.cost.quality ?? 'unavailable'}
              {...(rollup?.cost.quality === 'estimated' ? { label: 'est.' } : {})}
            />
          )}
        />
        <StatTile
          label="Tasks done"
          value={total === 0 ? <MeasuredValue value={null} unavailableReason="No tasks reported" /> : <span>{done} / {total}</span>}
          meta={<span className="xs">{total === 0 ? 'No tasks reported' : `${total - done} remaining`}</span>}
        />
      </div>
    </>
  );
}

export function Timeline() {
  const snapshot = useDashboard((state) => state.snapshot);
  const events = useDashboard((state) => state.events);
  const privacyMode = useDashboard((state) => state.privacyMode);
  const connection = useDashboard((state) => state.connection);
  const nowMs = useNowMs();
  const fitRef = useTimelineFit<HTMLDivElement>(Boolean(snapshot));

  const agents = useMemo(() => snapshot?.agents ?? EMPTY_AGENTS, [snapshot]);
  const projects = useMemo(() => snapshot?.projects ?? EMPTY_PROJECTS, [snapshot]);
  const connections = useMemo(() => snapshot?.connections ?? EMPTY_CONNECTIONS, [snapshot]);
  const integrations = useMemo(() => snapshot?.integrations ?? EMPTY_INTEGRATIONS, [snapshot]);
  const pseudonyms = useMemo(() => buildPseudonymIndex(snapshot), [snapshot]);
  const tools = useMemo(() => collectTools(events), [events]);

  const [range, setRange] = useState<RangeKey>('live');
  const [filters, setFilters] = useState<TimelineFilters>(() => defaultFilters(readQueryParam('agent') ?? ALL));
  const [pausedSequence, setPausedSequence] = useState<number | null>(null);
  const [pausedAtMs, setPausedAtMs] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pageSize, setPageSize] = useState(PAGE_SIZE);

  // Freeze the range window at the pause moment so finite-range rows do not
  // age out of the paused list (or drift the pending count) each tick.
  const effectiveNowMs = pausedSequence !== null && pausedAtMs !== null ? pausedAtMs : nowMs;
  const rows = useMemo(
    () => buildTimelineRows(events, agents, filters, rangeMinutesFor(range), effectiveNowMs),
    [events, agents, filters, range, effectiveNowMs],
  );
  const split = useMemo(() => splitByPause(rows, pausedSequence), [rows, pausedSequence]);
  const histogram = useMemo(
    () => eventsPerMinute(split.visible, rangeMinutesFor(range), effectiveNowMs),
    [split.visible, range, effectiveNowMs],
  );
  const selected = useMemo(
    () => events.find((event) => event.eventId === selectedId) ?? null,
    [events, selectedId],
  );

  function update(patch: Partial<TimelineFilters>): void {
    setFilters((current) => ({ ...current, ...patch }));
    setPageSize(PAGE_SIZE);
  }

  function clearFilters(): void {
    setFilters(defaultFilters());
    setPageSize(PAGE_SIZE);
  }

  function togglePause(): void {
    if (pausedSequence === null) {
      const highest = events.reduce((max, event) => Math.max(max, event.hostSequence), 0);
      setPausedSequence(highest);
      setPausedAtMs(Date.now());
    } else {
      setPausedSequence(null);
      setPausedAtMs(null);
    }
  }

  if (!snapshot || connection === 'disconnected' || connection === 'reconnecting') {
    return (
      <div className="page">
        <HostUnreachableState
          connection={connection}
          asOf={snapshot?.asOf ?? null}
          onRetry={requestReconnect}
        />
      </div>
    );
  }

  const visible = split.visible.slice(0, pageSize);
  const canLoadOlder = split.visible.length > pageSize;
  const histogramWindow = rangeMinutesFor(range) ?? 15;
  const noEvents = rows.length === 0;
  const paused = pausedSequence !== null;
  const filtered = filters.agentId !== ALL || filters.category !== ALL || filters.tool !== ALL ||
    filters.projectId !== ALL || filters.severity !== ALL || filters.search.trim().length > 0;

  return (
    <div className="page tl-page" ref={fitRef}>
      <header className="tl-header">
        <div className="tl-heading">
          <div className="tl-heading-line">
            <h1 className="page-title">Activity Timeline</h1>
            <div className="tl-status">
              <span className="sr-only" aria-live="polite">
                {paused ? `${split.pending.length} new events waiting` : 'Live'}
              </span>
              {paused ? (
                <button
                  type="button"
                  className="tl-resume-pill"
                  onClick={() => { setPausedSequence(null); setPausedAtMs(null); }}
                  aria-label={`Resume the timeline. ${split.pending.length} new event${split.pending.length === 1 ? '' : 's'} waiting.`}
                >
                  <Tag tone="amber">
                    Paused · {split.pending.length} new event{split.pending.length === 1 ? '' : 's'} · Resume
                  </Tag>
                </button>
              ) : (
                <Tag tone="mint">
                  Live · {rangeLabelFor(range)} window
                </Tag>
              )}
            </div>
          </div>
          <p className="page-subtitle">Chronological view of all agent activity and system events</p>
        </div>
        <div className="tl-header-controls">
          <div className="tl-ranges" role="group" aria-label="Time range">
            {RANGES.map((option) => (
              <button
                key={option.key}
                type="button"
                className="tl-range"
                aria-pressed={range === option.key}
                onClick={() => {
                  setRange(option.key);
                  setPageSize(PAGE_SIZE);
                }}
              >
                {option.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className={paused ? 'btn btn-primary' : 'btn'}
            onClick={togglePause}
            aria-pressed={paused}
            title={paused ? 'Resume the live event list' : 'Freeze the event list'}
          >
            {paused ? <Play size={16} aria-hidden="true" /> : <Pause size={16} aria-hidden="true" />}
            {paused ? 'Resume' : 'Pause'}
          </button>
        </div>
      </header>

      <section className="tl-filters" aria-label="Timeline filters">
        <div className="tl-field">
          <label className="sr-only" htmlFor="tl-agent-filter">Agent</label>
          <select
            id="tl-agent-filter"
            className="tl-select"
            value={filters.agentId}
            onChange={(event) => update({ agentId: event.target.value })}
          >
            <option value={ALL}>All agents</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {maskAgentName(agent.name, agentPseudonymIndex(pseudonyms, agent.id), privacyMode)}
              </option>
            ))}
          </select>
        </div>

        <div className="tl-field">
          <label className="sr-only" htmlFor="tl-category-filter">Event category</label>
          <select
            id="tl-category-filter"
            className="tl-select"
            value={filters.category}
            onChange={(event) => update({ category: event.target.value as TimelineFilters['category'] })}
          >
            <option value={ALL}>All events</option>
            {EVENT_CATEGORIES.map((category) => (
              <option key={category} value={category}>{CATEGORY_LABEL[category]}</option>
            ))}
          </select>
        </div>

        <div className="tl-field">
          <label className="sr-only" htmlFor="tl-tool-filter">Tool</label>
          <select
            id="tl-tool-filter"
            className="tl-select"
            value={filters.tool}
            onChange={(event) => update({ tool: event.target.value })}
          >
            <option value={ALL}>All tools</option>
            {tools.map((tool) => <option key={tool} value={tool}>{tool}</option>)}
          </select>
        </div>

        <div className="tl-field">
          <label className="sr-only" htmlFor="tl-project-filter">Project</label>
          <select
            id="tl-project-filter"
            className="tl-select"
            value={filters.projectId}
            onChange={(event) => update({ projectId: event.target.value })}
          >
            <option value={ALL}>All projects</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {maskProjectName(project.name, projectPseudonymIndex(pseudonyms, project.id), privacyMode)}
              </option>
            ))}
          </select>
        </div>

        <div className="tl-field">
          <label className="sr-only" htmlFor="tl-severity-filter">Severity</label>
          <select
            id="tl-severity-filter"
            className="tl-select"
            value={filters.severity}
            onChange={(event) => update({ severity: event.target.value as TimelineFilters['severity'] })}
          >
            <option value={ALL}>All severities</option>
            {SEVERITIES.map((severity) => (
              <option key={severity} value={severity}>{severity}</option>
            ))}
          </select>
        </div>

        <div className="tl-field tl-field-search">
          <label className="sr-only" htmlFor="tl-search">Search event titles</label>
          <Search size={15} aria-hidden="true" className="tl-search-icon" />
          <input
            id="tl-search"
            type="search"
            className="tl-input"
            placeholder="Search event titles"
            value={filters.search}
            onChange={(event) => update({ search: event.target.value })}
          />
        </div>

        <IconButton label="Clear filters" size="sm" className="tl-clear" onClick={clearFilters} disabled={!filtered}>
          <Filter size={16} aria-hidden="true" />
        </IconButton>
      </section>

      <div className="tl-grid">
        <aside className="tl-side" aria-label="Session and agents">
          <TimelineSidebar />
        </aside>

        <div className="tl-center">
          <Panel
            title="Events"
            subtitle={`${filtered ? 'Filtered' : 'All activity'} · ${split.visible.length} event${split.visible.length === 1 ? '' : 's'}`}
            className="tl-list-panel"
            actions={canLoadOlder ? (
              <button type="button" className="btn btn-quiet xs" onClick={() => setPageSize((size) => size + PAGE_SIZE)}>
                Load older
              </button>
            ) : null}
          >
            {noEvents ? (
              agents.length === 0 ? (
                <NoAgentsState
                  snapshotConnections={connections}
                  snapshotIntegrations={integrations}
                  projects={projects}
                  onOpenSettings={() => navigate('/settings')}
                />
              ) : (
                <EmptyState
                  title={filtered ? 'No matching events' : 'No events yet'}
                  description={filtered
                    ? 'Adjust the filters or search to widen the result.'
                    : 'Events appear here as soon as an agent reports activity in this WorkSession.'}
                />
              )
            ) : (
              <ol className="tl-list tl-list-fill" aria-label="Event list">
                {visible.map((row) => (
                  <EventRow
                    key={row.event.eventId}
                    row={row}
                    selected={selectedId === row.event.eventId}
                    privacyMode={privacyMode}
                    onSelect={(eventId) => setSelectedId((current) => (current === eventId ? null : eventId))}
                  />
                ))}
              </ol>
            )}
            {canLoadOlder ? (
              <p className="xs faint tl-load-note">
                Showing {visible.length} of {split.visible.length} events. Older rows are loaded on demand.
              </p>
            ) : null}
          </Panel>

          <Panel
            title="Events per minute"
            subtitle={`Observed minutes · ${histogramWindow}m range`}
            badge={(
              <>
                <Tag tone="cyan">{histogram.peak > 0 ? `peak ${histogram.peak}/min` : 'No data'}</Tag>
                <QualityBadge quality="derived" />
              </>
            )}
            className="tl-histogram"
          >
            <MinuteChart
              values={histogram.values}
              label={`Events per minute, peak ${histogram.peak}, ${histogramWindow} minute range`}
              height={92}
              tone="cyan"
              slots={histogramWindow}
            />
            <p className="xs muted">
              Bars cover the observed span only. Minutes with no recorded event inside it are gaps, not
              "no activity"; unobserved minutes outside the span are not plotted.
            </p>
          </Panel>
        </div>

        <div className="tl-detail">
          <EventDetails
            event={selected}
            agents={agents}
            tasks={snapshot.tasks}
            events={events}
            privacyMode={privacyMode}
          />
          <Panel
            title="Activity by Type"
            subtitle="Last 15 minutes, all agents"
            badge={<QualityBadge quality="derived" />}
            className="tl-donut-panel"
          >
            <ActivityDonut events={events} />
          </Panel>
        </div>
      </div>
    </div>
  );
}

function ActivityDonut({ events }: { events: readonly NormalizedEvent[] }) {
  const counts = new Map<string, number>();
  const cutoff = Date.now() - 15 * 60_000;
  for (const event of events) {
    const at = Date.parse(event.observedTimestamp);
    if (!Number.isFinite(at) || at < cutoff) continue;
    if (event.type === 'response.delta') continue;
    const label = CATEGORY_LABEL[eventCategory(event.type)];
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const total = [...counts.values()].reduce((sum, value) => sum + value, 0);
  if (total === 0) {
    return <p className="muted small">No activity in the last 15 minutes.</p>;
  }
  const entries = [...counts.entries()]
    .filter(([, value]) => value > 0)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  return (
    <div className="tl-donut">
      <Donut
        segments={entries.map(([label, value]) => ({
          label,
          value,
          color: CHART_COLORS[donutTone(label)],
        }))}
        label="Activity by type, last 15 minutes"
        size={132}
        thickness={14}
        centerValue={String(total)}
        centerLabel="events"
        showLegend={false}
      />
      <ul className="tl-donut-legend">
        {entries.map(([label, value]) => (
          <li key={label}>
            <span className="tl-donut-swatch" data-tone={donutTone(label)} aria-hidden="true" />
            <span className="tl-donut-label">{label}</span>
            <span className="tl-donut-value tabular">{`${Math.round((value / total) * 100)}%`}</span>
            <span className="tl-donut-count xs faint">{value}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function donutTone(label: string): 'iris' | 'cyan' | 'mint' | 'amber' | 'coral' {
  const category = EVENT_CATEGORIES.find((candidate) => CATEGORY_LABEL[candidate] === label);
  const tone = category ? CATEGORY_TONE[category] : 'iris';
  return tone === 'neutral' ? 'iris' : tone;
}
