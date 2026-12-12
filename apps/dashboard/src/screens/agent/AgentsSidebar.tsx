import { Bot, Users } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { AgentGroup, AgentInstance, AgentStatus, Project, Quality } from '@aidash/contracts';
import { AGENT_STATUSES } from '@aidash/contracts';
import { useDashboard } from '../../store';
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
  agent?: AgentInstance;
  group?: AgentGroup;
  roleLabel: AgentRoleLabel | null;
  subagentCount: number;
  busyCount: number;
}

const EMPTY_AGENTS: readonly AgentInstance[] = [];
const EMPTY_GROUPS: readonly AgentGroup[] = [];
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
  const snapshot = useDashboard((state) => state.snapshot);
  const privacyMode = useDashboard((state) => state.privacyMode);
  const agentRoles = useDashboard((state) => state.agentRoles);
  const [filters, setFilters] = useState<AgentFilters>(() => readAgentFiltersFromLocation());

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

  const entries = useMemo<SidebarEntry[]>(() => {
    const agents = snapshot?.agents ?? EMPTY_AGENTS;
    const groups = snapshot?.groups ?? EMPTY_GROUPS;
    const projects = snapshot?.projects ?? EMPTY_PROJECTS;
    const pseudonyms = buildPseudonymIndex(snapshot);

    function projectLabel(projectId: string | undefined): string {
      return projectId ? projectDisplayName(projectId, projects, privacyMode) : '';
    }

    const list: SidebarEntry[] = agents.map((agent) => {
      const context = contextFor(snapshot, agent.id);
      const children = agents.filter((candidate) => candidate.parentAgentId === agent.id);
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
        agent,
        roleLabel: agentRoles ? agentRole(agent, agentIntegrationId(snapshot, agent), { agentRoles }) : null,
        subagentCount: children.length,
        busyCount: children.filter((child) => isBusyStatus(effectiveAgentStatus(child))).length,
      };
    });
    for (const group of groups) {
      const members = group.agentIds.flatMap((id) => {
        const agent = agents.find((candidate) => candidate.id === id);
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
        group,
        roleLabel: null,
        subagentCount: members.length,
        busyCount: members.filter((member) => isBusyStatus(effectiveAgentStatus(member))).length,
      });
    }
    return list;
  }, [snapshot, privacyMode, agentRoles]);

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
    <Panel title={`Agents (${entries.length})`} className="dr-sidebar-list">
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
                  <span className="dr-sidebar-sub">
                    {entry.kind === 'group'
                      ? `${entry.busyCount} subagents active`
                      : entry.agent?.role ?? entry.agent?.model ?? 'Agent'}
                  </span>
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
