import { Bot, LayoutGrid, Search, Users } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentGroup, AgentInstance, AgentRole, AgentStatus, Connection, DashboardSnapshot, MetricRollup, Project, Quality,
} from '@aidash/contracts';
import { AGENT_STATUSES } from '@aidash/contracts';
import { useDashboard } from '../../store';
import type { DashboardStore } from '../../store';
import { maskAgentName } from '../../store/privacy';
import { agentPseudonymIndex, buildPseudonymIndex, groupPseudonymIndex } from '../../lib/pseudonyms';
import { agentIntegrationId, agentRole, isBusyStatus, projectDisplayName } from '../../store/selectors';
import type { AgentRoleLabel } from '../../store/selectors';
import { AgentRoleTag, MeasuredValue, Panel, QualityBadge, StatusChip } from '../../components/ui';
import { navigate } from '../../app/router';
import { AgentFilterBar } from './AgentFilterBar';
import {
  EMPTY_AGENT_FILTERS, effectiveAgentStatus, matchesAgentFilters, providerOptions,
  readAgentFiltersFromLocation, serializeAgentFilters, writeAgentFiltersToLocation,
} from './agentFilters';
import type { AgentFilters } from './agentFilters';
import { SwarmGrid } from './SwarmGrid';
import { contextFor } from './helpers';

interface SidebarEntry {
  kind: 'agent' | 'group';
  id: string;
  name: string;
  /** Project and model are only search text; they are not rendered in the row. */
  project: string;
  model: string;
  providers: readonly string[];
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
const EMPTY_PROJECTS: readonly Project[] = [];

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
  const projects = snapshot?.projects ?? EMPTY_PROJECTS;
  const pseudonyms = buildPseudonymIndex(snapshot);
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const children = new Map<string, AgentInstance[]>();
  for (const agent of agents) {
    if (!agent.parentAgentId) continue;
    const siblings = children.get(agent.parentAgentId);
    if (siblings) siblings.push(agent);
    else children.set(agent.parentAgentId, [agent]);
  }

  function projectLabel(projectId: string | undefined): string {
    return projectId ? projectDisplayName(projectId, projects, privacyMode) : '';
  }

  const list: SidebarEntry[] = agents.map((agent) => {
    const context = contextFor(snapshot, agent.id);
    const kids = children.get(agent.id) ?? EMPTY_AGENTS;
    return {
      kind: 'agent',
      id: agent.id,
      name: maskAgentName(agent.name, agentPseudonymIndex(pseudonyms, agent.id), privacyMode),
      project: projectLabel(agent.projectId),
      model: agent.model ?? '',
      providers: agent.provider ? [agent.provider] : [],
      status: effectiveAgentStatus(agent),
      contextPercent: context?.percent ?? null,
      contextQuality: context?.quality ?? null,
      subtitle: agent.role ?? agent.model ?? 'Agent',
      roleLabel: agentRoles ? agentRole(agent, agentIntegrationId(snapshot, agent), { agentRoles }) : null,
      subagentCount: kids.length,
      busyCount: kids.filter((child) => isBusyStatus(effectiveAgentStatus(child))).length,
    };
  });

  for (const group of groups) {
    const members = group.agentIds.flatMap((id) => {
      const agent = agentsById.get(id);
      return agent ? [agent] : [];
    });
    const providers = new Set<string>();
    const memberProjects = new Set<string>();
    const memberModels = new Set<string>();
    for (const member of members) {
      if (member.provider) providers.add(member.provider);
      const project = projectLabel(member.projectId);
      if (project) memberProjects.add(project);
      if (member.model) memberModels.add(member.model);
    }
    const busyCount = members.filter((member) => isBusyStatus(effectiveAgentStatus(member))).length;
    list.push({
      kind: 'group',
      id: group.id,
      name: maskAgentName(group.name, groupPseudonymIndex(pseudonyms, group.id), privacyMode),
      project: [...memberProjects].join(' '),
      model: [...memberModels].join(' '),
      providers: [...providers],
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

function sameProviders(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((provider, index) => provider === right[index]);
}

function sameEntry(left: SidebarEntry, right: SidebarEntry): boolean {
  return left.kind === right.kind &&
    left.id === right.id &&
    left.name === right.name &&
    left.project === right.project &&
    left.model === right.model &&
    sameProviders(left.providers, right.providers) &&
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
  projects: readonly Project[];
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
  const projects = snapshot?.projects ?? EMPTY_PROJECTS;
  const rollups = snapshot?.rollups ?? EMPTY_ROLLUPS;
  const connections = snapshot?.connections ?? EMPTY_CONNECTIONS;
  if (cache &&
      cache.privacyMode === state.privacyMode &&
      cache.agentRoles === state.agentRoles &&
      cache.agents === agents &&
      cache.groups === groups &&
      cache.projects === projects &&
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
      projects,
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
  const [filters, setFilters] = useState<AgentFilters>(() => readAgentFiltersFromLocation());
  const [swarmOpen, setSwarmOpen] = useState(false);
  const closeSwarm = useCallback(() => setSwarmOpen(false), []);

  // The hash is the source of truth: address-bar edits and back/forward must
  // update the list instead of leaving the URL and the rows disagreeing.
  useEffect(() => {
    const syncFromLocation = (): void => {
      const next = readAgentFiltersFromLocation();
      setFilters(next);
      const canonical = serializeAgentFilters(next, window.location.hash);
      if (canonical !== window.location.hash) writeAgentFiltersToLocation(next);
    };
    window.addEventListener('hashchange', syncFromLocation);
    window.addEventListener('popstate', syncFromLocation);
    return () => {
      window.removeEventListener('hashchange', syncFromLocation);
      window.removeEventListener('popstate', syncFromLocation);
    };
  }, []);

  // A persisted chip stays visible even when its last matching row is filtered out,
  // otherwise the only way back is Clear.
  const statusOptions = useMemo(
    () => AGENT_STATUSES.filter((status) =>
      filters.statuses.includes(status) || entries.some((entry) => entry.status === status)),
    [entries, filters.statuses],
  );
  const providers = useMemo(() => {
    const options = providerOptions(entries);
    for (const provider of filters.providers) {
      if (!options.includes(provider)) options.push(provider);
    }
    return options.sort((left, right) => left.localeCompare(right));
  }, [entries, filters.providers]);
  const visible = entries.filter((entry) => matchesAgentFilters(entry, filters));
  const filterHash = serializeAgentFilters(filters);

  function changeFilters(next: AgentFilters): void {
    setFilters(next);
    writeAgentFiltersToLocation(next);
  }

  return (
    <>
      <Panel
        title={`Agents (${entries.length})`}
        className="dr-sidebar-list"
        actions={(
          <button
            type="button"
            className="dr-swarm-open"
            aria-haspopup="dialog"
            aria-expanded={swarmOpen}
            title="Open swarm grid"
            onClick={() => setSwarmOpen(true)}
          >
            <LayoutGrid size={15} aria-hidden="true" />
            <span className="dr-swarm-open-label">Grid</span>
          </button>
        )}
      >
        <AgentFilterBar
          filters={filters}
          statusOptions={statusOptions}
          providerOptions={providers}
          resultCount={visible.length}
          totalCount={entries.length}
          onChange={changeFilters}
        />

        {visible.length === 0 ? (
          <p className="muted small dr-sidebar-empty">No agents match this filter.</p>
        ) : (
          <ul className="dr-sidebar-rows">
            {visible.map((entry) => (
              <li key={`${entry.kind}:${entry.id}`}>
                <a
                  className="dr-sidebar-row"
                  href={`/agents/${encodeURIComponent(entry.id)}${filterHash}`}
                  aria-current={entry.id === activeId ? 'page' : undefined}
                  onClick={(event) => {
                    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    navigate(`/agents/${encodeURIComponent(entry.id)}${filterHash}`);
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
      <SwarmGrid open={swarmOpen} activeId={activeId} onClose={closeSwarm} />
    </>
  );
}
