import { Bot, LayoutGrid, Users, X } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentInstance } from '@aidash/contracts';
import { useDashboard } from '../../store';
import { maskAgentName } from '../../store/privacy';
import { agentPseudonymIndex, buildPseudonymIndexFrom, groupPseudonymIndex } from '../../lib/pseudonyms';
import type { PseudonymIndex } from '../../lib/pseudonyms';
import { EMPTY_SWARM_GROUPING, selectSwarmGrouping } from '../../store/selectors';
import type { SwarmGroup, SwarmGroupKind } from '../../store/selectors';
import { formatRelativeAge, StatusChip } from '../../components/ui';
import { navigate } from '../../app/router';
import { useNow } from '../settings/useNow';

/** Tiles mounted before the grid asks the operator to expand a large swarm. */
export const SWARM_RENDER_LIMIT = 80;

const FOCUSABLE = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export interface SwarmGroupSlice {
  group: SwarmGroup;
  members: readonly AgentInstance[];
  /** Members of this group past the render budget. */
  hidden: number;
}

export interface SwarmSlices {
  slices: readonly SwarmGroupSlice[];
  rendered: number;
  hidden: number;
}

/**
 * Cap the tiles an enormous swarm mounts so 100+ agents do not each incur React
 * work on every batch. The drawer offers an explicit "show all" control for the rest.
 */
export function sliceSwarmGroups(groups: readonly SwarmGroup[], limit: number): SwarmSlices {
  let remaining = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : Number.POSITIVE_INFINITY;
  let rendered = 0;
  let hidden = 0;
  const slices: SwarmGroupSlice[] = [];
  for (const group of groups) {
    if (remaining <= 0) {
      hidden += group.members.length;
      continue;
    }
    const members = group.members.length <= remaining ? group.members : group.members.slice(0, remaining);
    const groupHidden = group.members.length - members.length;
    remaining -= members.length;
    rendered += members.length;
    hidden += groupHidden;
    if (members.length > 0) slices.push({ group, members, hidden: groupHidden });
  }
  return { slices, rendered, hidden };
}

const EMPTY_PSEUDONYMS: PseudonymIndex = {
  agents: new Map(), groups: new Map(), projects: new Map(), worktrees: new Map(),
};

/**
 * Mark the app behind the drawer inert so the dialog's focus trap is not the only
 * barrier. Walks the drawer's ancestor chain and flags every sibling it meets,
 * never the chain itself. Returns each element's prior `inert` state so closing
 * this drawer cannot make another overlay's inert background interactive.
 */
function inertBackground(drawer: HTMLElement | null): Map<HTMLElement, boolean> {
  const previous = new Map<HTMLElement, boolean>();
  if (typeof document === 'undefined' || !drawer) return previous;
  let node: Node = drawer;
  while (node !== document.body && node.parentNode) {
    const parent = node.parentNode;
    if (!(parent instanceof HTMLElement)) break;
    for (const child of Array.from(parent.children)) {
      if (child === node || !(child instanceof HTMLElement)) continue;
      if (!previous.has(child)) previous.set(child, child.hasAttribute('inert'));
      child.setAttribute('inert', '');
    }
    node = parent;
  }
  return previous;
}

/** Restore only the elements this drawer touched, to the state it found them in. */
function restoreBackground(previous: ReadonlyMap<HTMLElement, boolean>): void {
  for (const [element, wasInert] of previous) {
    if (wasInert) element.setAttribute('inert', '');
    else element.removeAttribute('inert');
  }
}

export interface SwarmGridProps {
  open: boolean;
  activeId: string;
  onClose: () => void;
}

interface SwarmTileProps {
  agent: AgentInstance;
  /** Resolved agent pseudonym position: a number keeps the memo stable between batches. */
  agentIndex: number;
  now: number;
  privacyMode: boolean;
  active: boolean;
  onFocus: (agentId: string) => void;
}

/** One agent tile: memoized so a batch or age tick repaints the grid, not every child. */
const SwarmTile = memo(function SwarmTile({
  agent, agentIndex, now, privacyMode, active, onFocus,
}: SwarmTileProps) {
  const status = agent.effectiveStatus ?? agent.status;
  const lastActivity = agent.liveness?.lastEventAt ?? agent.lastObservedAt ?? null;
  const age = formatRelativeAge(lastActivity, now);
  const name = maskAgentName(agent.name, agentIndex, privacyMode);

  return (
    <button
      type="button"
      className="dr-swarm-tile"
      data-status={status}
      data-agent-id={agent.id}
      data-active={active ? 'true' : undefined}
      title={age ? `Last activity ${age} ago` : 'Last activity not reported'}
      onClick={() => onFocus(agent.id)}
    >
      <span className="dr-swarm-tile-top">
        <span className="dr-swarm-name truncate">{name}</span>
        <span className="dr-swarm-age">{age ? `${age} ago` : '—'}</span>
      </span>
      <span
        className="dr-swarm-model truncate"
        title={agent.model ? `Model ${agent.model}` : 'Model not reported'}
      >
        {agent.model ?? '—'}
      </span>
      <StatusChip status={status} compact />
    </button>
  );
});

function GroupIcon({ kind }: { kind: SwarmGroupKind }) {
  if (kind === 'group') return <Users size={14} aria-hidden="true" />;
  if (kind === 'parent') return <Bot size={14} aria-hidden="true" />;
  return <LayoutGrid size={14} aria-hidden="true" />;
}

function groupLabel(group: SwarmGroup, pseudonyms: PseudonymIndex, privacyMode: boolean): string {
  if (group.label === null) return 'Other agents';
  if (group.kind === 'group') {
    return maskAgentName(group.label, groupPseudonymIndex(pseudonyms, group.id), privacyMode);
  }
  const ownerId = group.parentId ?? group.id;
  return maskAgentName(group.label, agentPseudonymIndex(pseudonyms, ownerId), privacyMode);
}

export function SwarmGrid({ open, activeId, onClose }: SwarmGridProps) {
  const snapshot = useDashboard((state) => state.snapshot);
  const privacyMode = useDashboard((state) => state.privacyMode);
  // A closed drawer must not group the whole swarm on every snapshot batch; gate
  // the selector on open so the work happens on the open transition instead.
  const grouping = useDashboard(
    (state) => (open ? selectSwarmGrouping(state) : EMPTY_SWARM_GROUPING),
  );
  // Ages tick slowly so 100+ tiles do not repaint at chart cadence.
  const now = useNow(open ? 15_000 : null);
  const agents = snapshot?.agents;
  const groups = snapshot?.groups;
  const projects = snapshot?.projects;
  const worktrees = snapshot?.worktrees;
  // Keyed on the entity arrays, not the snapshot object, so one batch costs one
  // index at most; a closed drawer skips the O(agents) build entirely.
  const pseudonyms = useMemo(
    () => (open
      ? buildPseudonymIndexFrom({ agents, groups, projects, worktrees })
      : EMPTY_PSEUDONYMS),
    [open, agents, groups, projects, worktrees],
  );
  const drawerRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const [limit, setLimit] = useState(SWARM_RENDER_LIMIT);
  const { slices, hidden } = useMemo(
    () => sliceSwarmGroups(grouping.groups, limit),
    [grouping, limit],
  );

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (open) return;
    setLimit(SWARM_RENDER_LIMIT);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const drawer = drawerRef.current;
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && activeElement !== document.body && !drawer?.contains(activeElement)) {
      openerRef.current = activeElement;
    }
    closeRef.current?.focus();
    const previousInert = inertBackground(drawer);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !drawer) return;
      const focusable = Array.from(drawer.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const current = document.activeElement;
      if (event.shiftKey) {
        if (current === first || !drawer.contains(current)) {
          event.preventDefault();
          last?.focus();
        }
      } else if (current === last || !drawer.contains(current)) {
        event.preventDefault();
        first?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      restoreBackground(previousInert);
      const opener = openerRef.current;
      if (opener?.isConnected) opener.focus();
    };
  }, [open]);

  const focusAgent = useCallback((agentId: string): void => {
    navigate(`/agents/${encodeURIComponent(agentId)}`);
    onClose();
  }, [onClose]);

  if (!open) return null;

  return (
    <div className="dr-swarm-overlay" role="presentation" onClick={onClose}>
      <section
        ref={drawerRef}
        className="dr-swarm-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`Swarm grid, ${grouping.total} agents`}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="dr-swarm-head">
          <div className="dr-swarm-heading">
            <span className="dr-swarm-icon" aria-hidden="true"><LayoutGrid size={16} /></span>
            <div>
              <h2 className="dr-swarm-title">Swarm grid</h2>
              <span className="dr-swarm-sub">
                {grouping.total} agents · {grouping.groups.length} groups
              </span>
            </div>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="dr-swarm-close"
            aria-label="Close swarm grid"
            title="Close swarm grid"
            onClick={onClose}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        {grouping.total === 0 ? (
          <p className="muted small dr-swarm-empty">No agents in this session.</p>
        ) : (
          <>
            <div className="dr-swarm-scroll">
              {slices.map((slice) => (
                <section className="dr-swarm-group" key={`${slice.group.kind}:${slice.group.id}`}>
                  <header className="dr-swarm-group-head">
                    <GroupIcon kind={slice.group.kind} />
                    <span className="truncate">{groupLabel(slice.group, pseudonyms, privacyMode)}</span>
                    <span className="dr-swarm-group-count">{slice.group.members.length}</span>
                  </header>
                  <div className="dr-swarm-grid">
                    {slice.members.map((agent) => (
                      <SwarmTile
                        key={agent.id}
                        agent={agent}
                        agentIndex={agentPseudonymIndex(pseudonyms, agent.id)}
                        now={now}
                        privacyMode={privacyMode}
                        active={agent.id === activeId}
                        onFocus={focusAgent}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </div>
            {hidden > 0 ? (
              <div className="dr-swarm-foot">
                <button
                  type="button"
                  className="dr-swarm-more"
                  onClick={() => setLimit(grouping.total)}
                >
                  Show all {grouping.total} agents
                </button>
                <span className="dr-swarm-more-note">{hidden} more hidden to keep the grid fast</span>
              </div>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}
