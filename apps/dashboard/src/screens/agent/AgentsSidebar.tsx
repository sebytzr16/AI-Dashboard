import { Bot, Search, Users } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import type {
  AgentGroup, AgentInstance, AgentRole, AgentStatus, Connection, DashboardSnapshot, MetricRollup, Quality,
} from '@aidash/contracts';
import { AGENT_STATUSES } from '@aidash/contracts';
import { useDashboard } from '../../store';
import type { DashboardStore } from '../../store';
import { maskAgentName } from '../../store/privacy';
import { agentPseudonymIndex, buildPseudonymIndex, groupPseudonymIndex } from '../../lib/pseudonyms';
import { agentIntegrationId, agentRole, isBusyStatus } from '../../store/selectors';
import type { AgentRoleLabel } from '../../store/selectors';
import { AgentRoleTag, MeasuredValue, Panel, QualityBadge, StatusChip } from '../../components/ui';
import { navigate } from '../../app/router';
import { contextFor } from './helpers';

interface SidebarEntry {
  kind: 'agent' | 'group';
  id: string;
  name: string;
  status: AgentStatus;
  contextPercent: number | null;
  contextQuality: Quality | null;
  /** Second line: reported role/model for an agent, the active count for a group. */
  subtitle: string;
  roleLabel: AgentRoleLabel | null;
  subagentCount: number;
  busyCount: number;
}

const EMPTY_AGENTS: readonly AgentInstance[] = [];
const EMPTY_GROUPS: readonly AgentGroup[] = [];
const EMPTY_ROLLUPS: readonly MetricRollup[] = [];
const EMPTY_CONNECTIONS: readonly Connection[] = [];

function groupStatus(members: readonly AgentInstance[]): AgentStatus {
  if (members.some((member) => isBusyStatus(member.effectiveStatus ?? member.status))) return 'active';
  const statuses = members.map((member) => member.effectiveStatus ?? member.status);
  if (statuses.includes('blocked')) return 'blocked';
  if (statuses.includes('failed')) return 'failed';
  if (statuses.length > 0 && statuses.every((status) => status === 'completed')) return 'completed';
  if (statuses.includes('stale')) return 'stale';
  if (statuses.includes('unknown')) return 'unknown';
  return 'idle';
}

function buildEntries(
  snapshot: DashboardSnapshot | null,
  privacyMode: boolean,
  agentRoles: Readonly<Record<string, AgentRole>> | null,
): SidebarEntry[] {
  const agents = snapshot?.agents ?? EMPTY_AGENTS;
  const groups = snapshot?.groups ?? EMPTY_GROUPS;
  const pseudonyms = buildPseudonymIndex(snapshot);
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const children = new Map<string, AgentInstance[]>();
  for (const agent of agents) {
    if (!agent.parentAgentId) continue;
    const siblings = children.get(agent.parentAgentId);
    if (siblings) siblings.push(agent);
    else children.set(agent.parentAgentId, [agent]);
  }

  const list: SidebarEntry[] = agents.map((agent) => {
    const context = contextFor(snapshot, agent.id);
    const kids = children.get(agent.id) ?? EMPTY_AGENTS;
    return {
      kind: 'agent',
      id: agent.id,
      name: maskAgentName(agent.name, agentPseudonymIndex(pseudonyms, agent.id), privacyMode),
      status: agent.effectiveStatus ?? agent.status,
      contextPercent: context?.percent ?? null,
      contextQuality: context?.quality ?? null,
      subtitle: agent.role ?? agent.model ?? 'Agent',
      roleLabel: agentRoles ? agentRole(agent, agentIntegrationId(snapshot, agent), { agentRoles }) : null,
      subagentCount: kids.length,
      busyCount: kids.filter((child) => isBusyStatus(child.effectiveStatus ?? child.status)).length,
    };
  });

  for (const group of groups) {
    const members = group.agentIds.flatMap((id) => {
      const agent = agentsById.get(id);
      return agent ? [agent] : [];
    });
    const busyCount = members.filter((member) => isBusyStatus(member.effectiveStatus ?? member.status)).length;
    list.push({
      kind: 'group',
      id: group.id,
      name: maskAgentName(group.name, groupPseudonymIndex(pseudonyms, group.id), privacyMode),
      status: groupStatus(members),
      contextPercent: null,
      contextQuality: null,
      subtitle: `${busyCount} subagents active`,
      roleLabel: null,
      subagentCount: members.length,
      busyCount,
    });
  }
  return list;
}

function sameEntry(left: SidebarEntry, right: SidebarEntry): boolean {
  return left.kind === right.kind &&
    left.id === right.id &&
    left.name === right.name &&
    left.status === right.status &&
    left.contextPercent === right.contextPercent &&
    left.contextQuality === right.contextQuality &&
    left.subtitle === right.subtitle &&
    left.roleLabel === right.roleLabel &&
    left.subagentCount === right.subagentCount &&
    left.busyCount === right.busyCount;
}

/** Per-selector memo so two stores (or two views) never share cached rows. */
export interface AgentListCache {
  snapshot: DashboardSnapshot | null;
  privacyMode: boolean;
  agentRoles: Readonly<Record<string, AgentRole>> | null;
  agents: readonly AgentInstance[];
  groups: readonly AgentGroup[];
  rollups: readonly MetricRollup[];
  connections: readonly Connection[];
  entries: SidebarEntry[];
}

export interface AgentListSelection {
  entries: SidebarEntry[];
  cache: AgentListCache;
}

/**
 * Rows only read a connection's integration, so a new health timestamp on every
 * batch is not a reason to rebuild.
 */
function sameConnectionIntegrations(
  left: readonly Connection[],
  right: readonly Connection[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const leftConnection = left[index]!;
    const rightConnection = right[index]!;
    if (leftConnection.id !== rightConnection.id ||
        leftConnection.integrationId !== rightConnection.integrationId) {
      return false;
    }
  }
  return true;
}

/**
 * Sidebar rows in agent-then-group order. The host replaces the snapshot wrapper
 * (and health-only connection fields) on unrelated batches, so this keeps an
 * explicit per-selector cache: rows are rebuilt only when a rendered input changes,
 * and the previous array (and therefore the previous paint) is returned otherwise.
 */
export function selectAgentListEntries(
  cache: AgentListCache | null,
  state: DashboardStore,
): AgentListSelection {
  if (cache &&
      cache.snapshot === state.snapshot &&
      cache.privacyMode === state.privacyMode &&
      cache.agentRoles === state.agentRoles) {
    return { entries: cache.entries, cache };
  }
  const snapshot = state.snapshot;
  const agents = snapshot?.agents ?? EMPTY_AGENTS;
  const groups = snapshot?.groups ?? EMPTY_GROUPS;
  const rollups = snapshot?.rollups ?? EMPTY_ROLLUPS;
  const connections = snapshot?.connections ?? EMPTY_CONNECTIONS;
  if (cache &&
      cache.privacyMode === state.privacyMode &&
      cache.agentRoles === state.agentRoles &&
      cache.agents === agents &&
      cache.groups === groups &&
      cache.rollups === rollups &&
      sameConnectionIntegrations(cache.connections, connections)) {
    // Only the snapshot wrapper (sequence, recent events) changed.
    return { entries: cache.entries, cache: { ...cache, snapshot } };
  }
  const next = buildEntries(snapshot, state.privacyMode, state.agentRoles);
  const entries = cache &&
    next.length === cache.entries.length &&
    next.every((entry, index) => sameEntry(entry, cache.entries[index]!))
    ? cache.entries
    : next;
  return {
    entries,
    cache: {
      snapshot,
      privacyMode: state.privacyMode,
      agentRoles: state.agentRoles,
      agents,
      groups,
      rollups,
      connections,
      entries,
    },
  };
}

function useAgentListEntries(): SidebarEntry[] {
  const cacheRef = useRef<AgentListCache | null>(null);
  const select = useCallback((state: DashboardStore) => {
    const result = selectAgentListEntries(cacheRef.current, state);
    cacheRef.current = result.cache;
    return result.entries;
  }, []);
  return useDashboard(select);
}

/** Context cell for the agent list: an explicit em dash when capacity is unknown. */
export function AgentContext({ percent, quality }: { percent: number | null; quality: Quality | null }) {
  return (
    <span className="dr-sidebar-context">
      {percent === null ? (
        <span className="dr-context-track" aria-label="Context not available">
          <span className="dr-context-fill" data-level="ok" style={{ width: '0%' }} />
        </span>
      ) : (
        <span
          className="dr-context-track"
          role="meter"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(percent)}
          aria-label="Context usage"
        >
          <span
            className="dr-context-fill"
            data-level={percent >= 90 ? 'danger' : percent >= 70 ? 'warn' : 'ok'}
            style={{ width: `${Math.min(100, Math.max(2, percent))}%` }}
          />
        </span>
      )}
      <MeasuredValue
        value={percent}
        format={(value) => `${Math.round(value)}%`}
        unavailableReason="Context capacity not reported for this agent"
        className="xs"
      />
      {quality && quality !== 'exact' ? <QualityBadge quality={quality} /> : null}
    </span>
  );
}

export function AgentsSidebar({ activeId }: { activeId: string }) {
  const entries = useAgentListEntries();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<AgentStatus | 'all'>('all');

  const query = search.trim().toLowerCase();
  const visible = entries.filter((entry) => {
    if (status !== 'all' && entry.status !== status) return false;
    if (query.length > 0 && !entry.name.toLowerCase().includes(query)) return false;
    return true;
  });

  return (
    <Panel title={`Agents (${entries.length})`} className="dr-sidebar-list">
      <div className="dr-sidebar-controls">
        <div className="dr-search">
          <label className="sr-only" htmlFor="dr-agent-search">Search agents</label>
          <Search size={14} aria-hidden="true" />
          <input
            id="dr-agent-search"
            type="search"
            className="dr-search-input"
            placeholder="Search agents"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <label className="sr-only" htmlFor="dr-status-filter">Status</label>
        <select
          id="dr-status-filter"
          className="dr-status-select"
          value={status}
          onChange={(event) => setStatus(event.target.value as AgentStatus | 'all')}
        >
          <option value="all">All statuses</option>
          {AGENT_STATUSES.map((value) => (
            <option key={value} value={value}>{value.replace(/_/g, ' ')}</option>
          ))}
        </select>
      </div>

      {visible.length === 0 ? (
        <p className="muted small dr-sidebar-empty">No agents match this filter.</p>
      ) : (
        <ul className="dr-sidebar-rows">
          {visible.map((entry) => (
            <li key={`${entry.kind}:${entry.id}`}>
              <a
                className="dr-sidebar-row"
                href={entry.kind === 'group' ? `/agents/${encodeURIComponent(entry.id)}` : `/agents/${encodeURIComponent(entry.id)}`}
                aria-current={entry.id === activeId ? 'page' : undefined}
                onClick={(event) => {
                  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  navigate(`/agents/${encodeURIComponent(entry.id)}`);
                }}
              >
                <span className="dr-sidebar-icon" aria-hidden="true">
                  {entry.kind === 'group' ? <Users size={15} /> : <Bot size={15} />}
                </span>
                <span className="dr-sidebar-main">
                  <span className="dr-sidebar-name-row">
                    <span className="dr-sidebar-name truncate">{entry.name}</span>
                    {entry.roleLabel ? <AgentRoleTag role={entry.roleLabel} title={`${entry.roleLabel} role`} /> : null}
                  </span>
                  <span className="dr-sidebar-sub">{entry.subtitle}</span>
                  {entry.kind === 'agent' ? (
                    <AgentContext percent={entry.contextPercent} quality={entry.contextQuality} />
                  ) : null}
                </span>
                <span className="dr-sidebar-status">
                  <StatusChip status={entry.status} compact />
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
