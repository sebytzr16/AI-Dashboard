import { Bot, LayoutGrid, Search, Users } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import type { AgentGroup, AgentInstance, AgentStatus, Quality } from '@aidash/contracts';
import { AGENT_STATUSES } from '@aidash/contracts';
import { useDashboard } from '../../store';
import { maskAgentName } from '../../store/privacy';
import { agentPseudonymIndex, buildPseudonymIndex, groupPseudonymIndex } from '../../lib/pseudonyms';
import { agentIntegrationId, agentRole, isBusyStatus } from '../../store/selectors';
import type { AgentRoleLabel } from '../../store/selectors';
import { AgentRoleTag, MeasuredValue, Panel, QualityBadge, StatusChip } from '../../components/ui';
import { navigate } from '../../app/router';
import { SwarmGrid } from './SwarmGrid';
import { contextFor } from './helpers';

interface SidebarEntry {
  kind: 'agent' | 'group';
  id: string;
  name: string;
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
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<AgentStatus | 'all'>('all');
  const [swarmOpen, setSwarmOpen] = useState(false);
  const closeSwarm = useCallback(() => setSwarmOpen(false), []);

  const entries = useMemo<SidebarEntry[]>(() => {
    const agents = snapshot?.agents ?? EMPTY_AGENTS;
    const groups = snapshot?.groups ?? EMPTY_GROUPS;
    const pseudonyms = buildPseudonymIndex(snapshot);
    const list: SidebarEntry[] = agents.map((agent) => {
      const context = contextFor(snapshot, agent.id);
      const children = agents.filter((candidate) => candidate.parentAgentId === agent.id);
      return {
        kind: 'agent',
        id: agent.id,
        name: maskAgentName(agent.name, agentPseudonymIndex(pseudonyms, agent.id), privacyMode),
        status: agent.effectiveStatus ?? agent.status,
        contextPercent: context?.percent ?? null,
        contextQuality: context?.quality ?? null,
        agent,
        roleLabel: agentRoles ? agentRole(agent, agentIntegrationId(snapshot, agent), { agentRoles }) : null,
        subagentCount: children.length,
        busyCount: children.filter((child) => isBusyStatus(child.effectiveStatus ?? child.status)).length,
      };
    });
    for (const group of groups) {
      const members = group.agentIds.flatMap((id) => {
        const agent = agents.find((candidate) => candidate.id === id);
        return agent ? [agent] : [];
      });
      list.push({
        kind: 'group',
        id: group.id,
        name: maskAgentName(group.name, groupPseudonymIndex(pseudonyms, group.id), privacyMode),
        status: groupStatus(members),
        contextPercent: null,
        contextQuality: null,
        group,
        roleLabel: null,
        subagentCount: members.length,
        busyCount: members.filter((member) => isBusyStatus(member.effectiveStatus ?? member.status)).length,
      });
    }
    return list;
  }, [snapshot, privacyMode, agentRoles]);

  const query = search.trim().toLowerCase();
  const visible = entries.filter((entry) => {
    if (status !== 'all' && entry.status !== status) return false;
    if (query.length > 0 && !entry.name.toLowerCase().includes(query)) return false;
    return true;
  });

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
      <SwarmGrid open={swarmOpen} activeId={activeId} onClose={closeSwarm} />
    </>
  );
}
