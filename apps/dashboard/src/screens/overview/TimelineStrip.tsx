import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Radio } from 'lucide-react';
import type { AgentInstance } from '@aidash/contracts';
import { useDashboard } from '../../store';
import { connectionPill } from '../../store/selectors';
import { Panel, Tag } from '../../components/ui';
import {
  CATEGORY_LABEL, CATEGORY_TONE, eventsInProject, timelineRows,
} from './helpers';
import type { TimelineCategory } from './helpers';

const EMPTY_AGENTS: readonly AgentInstance[] = [];
/** The strip is a glance, not the timeline screen: the Overview caps the rows. */
export const TIMELINE_STRIP_MAX_ROWS = 6;
/**
 * Tall portrait workstation monitors (1080x1920) give the strip ~32 % of the
 * Overview height, so the measured row count must win over the tablet cap. The
 * 700px width floor keeps phones at zoom and narrow tall windows out.
 */
const TALL_PORTRAIT_QUERY = '(orientation: portrait) and (min-height: 1700px) and (min-width: 700px)';

const FILTERS: readonly { value: TimelineCategory | 'all'; label: string }[] = [
  { value: 'all', label: 'All events' },
  { value: 'agent', label: 'Agents' },
  { value: 'task', label: 'Tasks' },
  { value: 'tool', label: 'Tools' },
  { value: 'message', label: 'Messages' },
  { value: 'review', label: 'Reviews' },
  { value: 'alert', label: 'Alerts' },
  { value: 'failed', label: 'Failed' },
  { value: 'git', label: 'Git' },
];

export interface TimelineStripProps {
  /** Landscape keeps six rows; portrait panels stack the strip with four. */
  maxRows?: number;
}

export function TimelineStrip({ maxRows = TIMELINE_STRIP_MAX_ROWS }: TimelineStripProps = {}) {
  const events = useDashboard((state) => state.events);
  const agents = useDashboard((state) => state.snapshot?.agents ?? EMPTY_AGENTS);
  const projectId = useDashboard((state) => state.projectId);
  const privacyMode = useDashboard((state) => state.privacyMode);
  const connection = useDashboard((state) => state.connection);
  const snapshotMode = useDashboard((state) => state.snapshot?.mode ?? null);
  const [filter, setFilter] = useState<TimelineCategory | 'all'>('all');
  const [fitRows, setFitRows] = useState<number | null>(null);
  const pill = connectionPill(connection, snapshotMode);
  const scopedEvents = useMemo(
    () => eventsInProject(events, agents, projectId),
    [events, agents, projectId],
  );

  // Reads the DOM only, so its identity is stable for the component's lifetime:
  // the observer/listener wiring below must not be rebuilt on every streamed event.
  const measure = useCallback((): void => {
    const panel = document.querySelector<HTMLElement>('.overview-timeline');
    const body = panel?.querySelector<HTMLElement>('.panel-body');
    if (!panel || !body) return;
    const landscape = window.innerWidth >= 1100;
    // The `.panel-body` rect is border-box and includes its vertical padding;
    // only the content box holds timeline rows, so measure that instead.
    const bodyStyles = window.getComputedStyle(body);
    const verticalPadding = (Number.parseFloat(bodyStyles.paddingTop) || 0)
      + (Number.parseFloat(bodyStyles.paddingBottom) || 0);
    const bodyHeight = body.getBoundingClientRect().height - verticalPadding;
    const firstRow = body.querySelector<HTMLElement>('.timeline-row');
    const rowHeight = firstRow?.getBoundingClientRect().height ?? 0;
    if (bodyHeight <= 0 || rowHeight <= 0) return;
    const listStyles = window.getComputedStyle(body.querySelector('.timeline-list') ?? body);
    const gap = Number.parseFloat(listStyles.rowGap || listStyles.gap) || 0;
    const fit = Math.max(1, Math.floor((bodyHeight + gap) / (rowHeight + gap)));
    // Portrait keeps four rows on a tablet; a tall portrait monitor shows the
    // measured count, matching its 32 % strip in overview.css.
    const tallPortrait = typeof window.matchMedia === 'function'
      && window.matchMedia(TALL_PORTRAIT_QUERY).matches;
    setFitRows(landscape || tallPortrait ? fit : Math.min(4, fit));
  }, []);

  useEffect(() => {
    const panel = document.querySelector<HTMLElement>('.overview-timeline');
    if (!panel?.querySelector('.panel-body')) return;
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
  }, [measure]);

  // A filter change swaps the rendered rows, which changes the first-row height
  // measure() reads — re-measure once without tearing down the observer.
  useEffect(() => {
    measure();
  }, [filter, measure]);

  const effectiveMaxRows = fitRows ?? maxRows;

  const rows = useMemo(
    () => timelineRows(scopedEvents, agents, filter, privacyMode, effectiveMaxRows),
    [scopedEvents, agents, filter, privacyMode, effectiveMaxRows],
  );

  return (
    <Panel
      className="timeline-strip overview-timeline"
      title="Unified Timeline"
      subtitle="Real-time events across all agents"
      ariaLabel="Unified timeline"
      badge={(
        <Tag tone={pill.status === 'demo' ? 'iris' : pill.status === 'connected' ? 'mint' : 'amber'}>
          <Radio size={12} aria-hidden="true" />
          {pill.label}
        </Tag>
      )}
      actions={(
        <>
          <label className="sr-only" htmlFor="timeline-filter">Filter timeline</label>
          <select
            id="timeline-filter"
            className="shell-control timeline-filter xs"
            value={filter}
            onChange={(event) => setFilter(event.target.value as TimelineCategory | 'all')}
          >
            {FILTERS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </>
      )}
    >
      {rows.length === 0 ? (
        <p className="muted small">No matching events in this session yet.</p>
      ) : (
        <div className="timeline-list">
          {rows.map(({ event, category, time, text }) => (
            <div className="timeline-row" key={event.eventId}>
              <span className="timeline-time">{time}</span>
              <Tag tone={CATEGORY_TONE[category]}>{CATEGORY_LABEL[category]}</Tag>
              <span className="timeline-text">{text}</span>
            </div>
          ))}
        </div>
      )}
      <p className="sr-only">
        {`Showing ${rows.length} of ${scopedEvents.length} recent events. Metadata only: prompts and responses stay out of the timeline.`}
      </p>
    </Panel>
  );
}
