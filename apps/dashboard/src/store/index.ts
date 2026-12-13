import { create } from 'zustand';
import type {
  AgentRole, Alert, DashboardPanel, DashboardSnapshot, MetricSample, NormalizedEvent, OverviewPanelCount, ProjectedStatePatch,
  StreamCursor,
} from '@aidash/contracts';
import { DEFAULT_OVERVIEW_PANEL_COUNT } from '@aidash/contracts';
import {
  appendPoints, buildSeries, metricKey,
} from './metrics';
import type { MetricPoint } from './metrics';
import { applyEventsToSnapshot, applyProjectedState } from './projection';
import type { PanelSelectionState } from './selectors';

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export interface DashboardStore {
  snapshot: DashboardSnapshot | null;
  events: readonly NormalizedEvent[];
  samples: readonly MetricSample[];
  /** Bounded series index keyed by `seriesKey()`; untouched series keep their identity. */
  series: Readonly<Record<string, readonly MetricPoint[]>>;
  /** Panels from settings when available; `null` means use the snapshot panels. */
  configuredPanels: readonly DashboardPanel[] | null;
  /** How many live overview cards to render: 4, 6 or 8 from settings. */
  overviewPanelCount: OverviewPanelCount;
  /** Agent roles from settings; `null` until GET /settings resolves (or after a failed load, defaults are stored). */
  agentRoles: Readonly<Record<string, AgentRole>> | null;
  /** Previous automatic Overview selection; hysteresis keeps it until a challenger wins. */
  panelSelection: PanelSelectionState | null;
  cursor: StreamCursor;
  /** Monotonic counter bumped for every newly received event; drives idle dimming. */
  activityTick: number;
  connection: ConnectionState;
  /** Reconnects after a live connection, since this tab opened; never reset by a session boundary. */
  reconnectCount: number;
  hasGap: boolean;
  /** Increments each time a new gap window starts, so a recurrence is distinguishable. */
  gapGeneration: number;
  projectId: string | null;
  privacyMode: boolean;
  /** Bumped when a latency sample is recorded so `selectLatencyStats` re-runs. */
  latencyRevision: number;
  bumpLatencyRevision(): void;
  /** Opt-in browser notification for AttentionRequest evidence; off until settings load. */
  attentionNotifications: boolean;
  setConnection(connection: ConnectionState): void;
  selectProject(projectId: string | null): void;
  setPrivacyMode(privacyMode: boolean): void;
  applySnapshot(snapshot: DashboardSnapshot): void;
  applySettingsPanels(panels: readonly DashboardPanel[] | null): void;
  applyOverviewPanelCount(count: OverviewPanelCount): void;
  applyAgentRoles(agentRoles: Readonly<Record<string, AgentRole>> | null): void;
  applyAttentionNotifications(enabled: boolean): void;
  setPanelSelection(selection: PanelSelectionState | null): void;
  setGap(hasGap: boolean): void;
  /** Merge a streamed event batch. Events at or below the applied cursor are dropped. */
  applyEventBatch(events: readonly NormalizedEvent[], cursor: StreamCursor, patch?: ProjectedStatePatch): boolean;
  /** Alias kept for callers that predate `applyEventBatch`. */
  applyBatch(events: readonly NormalizedEvent[], cursor: StreamCursor): void;
  applyMetrics(samples: readonly MetricSample[], workSessionId: string | null): void;
  applyAlert(alert: Alert): void;
  reset(hasGap?: boolean): void;
}

export const EMPTY_CURSOR: StreamCursor = { workSessionId: null, lastHostSequence: null };
const MAX_EVENTS = 256;
const MAX_SAMPLES = 600;
/* Two minutes at the host's fastest 0.5 s tick stays well under this cap. */
const MAX_SERIES_POINTS = 240;

interface MergedEvents {
  events: readonly NormalizedEvent[];
  /** Events in `next` whose id was not already known; 0 for a replay of the same events. */
  added: number;
}

function mergeEvents(previous: readonly NormalizedEvent[], next: readonly NormalizedEvent[]): MergedEvents {
  if (!next.length) return { events: previous, added: 0 };
  const byId = new Map(previous.map((event) => [event.eventId, event]));
  let added = 0;
  for (const event of next) {
    if (!byId.has(event.eventId)) added += 1;
    byId.set(event.eventId, event);
  }
  return {
    events: [...byId.values()].sort((a, b) => a.hostSequence - b.hostSequence).slice(-MAX_EVENTS),
    added,
  };
}

export const useDashboard = create<DashboardStore>((set, get) => ({
  snapshot: null,
  events: [],
  samples: [],
  series: {},
  configuredPanels: null,
  overviewPanelCount: DEFAULT_OVERVIEW_PANEL_COUNT,
  agentRoles: null,
  panelSelection: null,
  cursor: EMPTY_CURSOR,
  activityTick: 0,
  connection: 'connecting',
  reconnectCount: 0,
  hasGap: false,
  gapGeneration: 0,
  projectId: null,
  privacyMode: false,
  latencyRevision: 0,
  attentionNotifications: false,

  bumpLatencyRevision: () => set((state) => ({ latencyRevision: state.latencyRevision + 1 })),
  setConnection: (connection) => set((state) => ({
    connection,
    // Only a live connection dropping is a reconnect: the first-ever failed
    // connect was never connected, and repeated retries stay in one outage.
    reconnectCount: connection === 'reconnecting' && state.connection === 'connected'
      ? state.reconnectCount + 1
      : state.reconnectCount,
  })),
  selectProject: (projectId) => set({ projectId }),
  setPrivacyMode: (privacyMode) => set({ privacyMode }),
  applySettingsPanels: (configuredPanels) => set({ configuredPanels }),
  applyOverviewPanelCount: (overviewPanelCount) => set({ overviewPanelCount }),
  applyAgentRoles: (agentRoles) => set({ agentRoles }),
  applyAttentionNotifications: (attentionNotifications) => set({ attentionNotifications }),
  setPanelSelection: (panelSelection) => set({ panelSelection }),
  setGap: (hasGap) => set((state) => ({
    hasGap,
    gapGeneration: hasGap && !state.hasGap ? state.gapGeneration + 1 : state.gapGeneration,
  })),

  applySnapshot: (snapshot) => set((state) => {
    const workSessionId = snapshot.workSession?.id ?? null;
    const sameSession = workSessionId === state.cursor.workSessionId;
    // A slow snapshot resolving after live batches must never rewind the cursor.
    if (sameSession && state.cursor.lastHostSequence !== null &&
        snapshot.throughHostSequence < state.cursor.lastHostSequence) return state;
    const merged = mergeEvents(sameSession ? state.events : [], snapshot.recentEvents);
    return {
      snapshot,
      events: merged.events,
      // A reconnect replay counts as activity even when the cursor sequence is unchanged;
      // a snapshot that repeats known events is not activity and must not restart the idle timer.
      activityTick: merged.added > 0 ? state.activityTick + 1 : state.activityTick,
      samples: snapshot.samples.slice(-MAX_SAMPLES),
      series: buildSeries(snapshot.samples.slice(-MAX_SAMPLES), MAX_SERIES_POINTS),
      projectId: snapshot.projects.some(({ id }) => id === state.projectId) ? state.projectId : null,
      // A new WorkSession starts with a fresh automatic selection.
      panelSelection: sameSession ? state.panelSelection : null,
      cursor: { workSessionId, lastHostSequence: snapshot.throughHostSequence },
    };
  }),

  applyEventBatch: (events, cursor, patch) => {
    const state = get();
    const snapshot = state.snapshot;
    if (patch) {
      if (!snapshot || snapshot.revision !== patch.baseRevision || !Number.isSafeInteger(patch.baseRevision) ||
          !Number.isSafeInteger(patch.revision) ||
          patch.revision <= patch.baseRevision || (snapshot.workSession?.id ?? null) !== cursor.workSessionId ||
          cursor.lastHostSequence === null || cursor.lastHostSequence < snapshot.throughHostSequence) return false;
    } else if (state.cursor.workSessionId !== null && state.cursor.workSessionId !== cursor.workSessionId) {
      return false;
    }
    const floor = state.cursor.workSessionId === cursor.workSessionId
      ? (state.cursor.lastHostSequence ?? -1)
      : -1;
    const fresh = events.filter((event) => event.hostSequence > floor);
    const highest = Math.max(floor, fresh.reduce((max, event) => Math.max(max, event.hostSequence), cursor.lastHostSequence ?? floor));
    if (!patch && !fresh.length && highest === (state.cursor.lastHostSequence ?? -1)) return true;
    const nextSnapshot = !snapshot ? null : patch ? applyProjectedState(snapshot, patch, highest)
      : snapshot.revision === undefined ? applyEventsToSnapshot(snapshot, fresh) : snapshot;
    const merged = mergeEvents(state.events, fresh);
    set({
      events: merged.events,
      activityTick: merged.added > 0 ? state.activityTick + 1 : state.activityTick,
      snapshot: nextSnapshot,
      cursor: {
        workSessionId: cursor.workSessionId,
        lastHostSequence: highest < 0 ? null : highest,
      },
    });
    return true;
  },

  applyBatch: (events, cursor) => get().applyEventBatch(events, cursor),

  applyMetrics: (samples, workSessionId) => set((state) => {
    if (state.cursor.workSessionId !== null && workSessionId !== null &&
        state.cursor.workSessionId !== workSessionId) return state;
    if (!samples.length) return state;
    const grouped = new Map<string, MetricSample[]>();
    for (const sample of samples) {
      const key = metricKey(sample);
      const bucket = grouped.get(key);
      if (bucket) bucket.push(sample);
      else grouped.set(key, [sample]);
    }
    const series: Record<string, readonly MetricPoint[]> = { ...state.series };
    for (const [key, bucket] of grouped) {
      series[key] = appendPoints(series[key], bucket, MAX_SERIES_POINTS);
    }
    return { samples: [...state.samples, ...samples].slice(-MAX_SAMPLES), series };
  }),

  applyAlert: (alert) => set((state) => {
    if (!state.snapshot || state.snapshot.revision !== undefined) return state;
    const alerts = state.snapshot.alerts.filter(({ id }) => id !== alert.id);
    alerts.push(alert);
    return { snapshot: { ...state.snapshot, alerts } };
  }),

  reset: (hasGap = false) => set((state) => ({
    snapshot: null,
    events: [],
    samples: [],
    series: {},
    panelSelection: null,
    cursor: EMPTY_CURSOR,
    projectId: null,
    hasGap,
    gapGeneration: hasGap && !state.hasGap ? state.gapGeneration + 1 : state.gapGeneration,
  })),
}));
